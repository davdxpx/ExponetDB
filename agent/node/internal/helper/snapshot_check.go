package helper

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"path"
	"strings"
)

// backupVerifySnapshot is backup.verify's second major: one restic snapshot, whole.
const backupVerifySnapshot = "backup.verify@2"

// globalsEnd is the line pg_dumpall writes last.
var globalsEnd = []byte("\n-- PostgreSQL database cluster dump complete\n")

// errRestoreStopped: pg_restore did not come to an answer, which says nothing about the dump.
var errRestoreStopped = errors.New("pg_restore did not run to its end")

// snapshotCheck proves the files of one restic snapshot (backup.verify@2):
// restic lists the snapshot, then hands out every file of it and compares each
// stored block with its hash; pg_restore reads every database dump to its last
// row, and the file of the roles must be whole. Nothing is written to disk and
// no SQL runs.
//
// The list comes first because restic dump ends with exit 0 and without a word
// when a directory of the snapshot is damaged: the files in it are just not
// there (restic 0.16.4). restic ls fails on it.
//
// It does not prove that the dumps restore: no server executes them.
func (e *engineRun) snapshotCheck(ctx context.Context, snapshot string) {
	const again = "; if a second verification fails too, make a new backup"
	unread := func(code int) {
		e.note("restic could not read the snapshot to its end (exit %d): the repository was not reachable or a stored block is damaged%s", code, again)
	}
	found := snapshotFiles{listed: map[string]int64{}}
	code, err := e.restic(ctx, []string{"ls", "--json", "--no-cache", "--no-lock", snapshot}, &lineWriter{tail: &tail{n: 1}, fn: found.list})
	if ctx.Err() != nil {
		return
	}
	if err != nil || code != 0 {
		unread(code)
		return
	}
	pr, pw := io.Pipe()
	read := make(chan error, 1)
	go func() {
		err := e.readSnapshot(ctx, pr, &found)
		// Read on after a fault: restic would wait for ever on a full pipe.
		_, _ = io.Copy(io.Discard, pr)
		read <- err
	}()
	code, err = e.restic(ctx, []string{"dump", "--no-cache", "--no-lock", "--archive", "tar", snapshot, "/"}, pw)
	_ = pw.Close()
	readErr := <-read
	if err == nil {
		c := code
		e.outcome.ExitCode = &c
	}
	switch {
	case ctx.Err() != nil:
		return
	case err != nil || code != 0:
		unread(code)
		return
	case errors.Is(readErr, errRestoreStopped):
		e.note("pg_restore could not run or was stopped on this host, so nothing is proven about the backup; verify it again")
		return
	case readErr != nil:
		e.note("the files of the snapshot could not be checked to their end%s", again)
		return
	}
	errs := int64(len(found.bad) + len(found.listed))
	if n := len(found.listed); n > 0 {
		e.note("%d files of the snapshot are listed and could not be read whole; make a new backup", n)
	}
	if found.dumps == 0 {
		errs++
		e.note("the snapshot holds no database dump; make a new backup")
	}
	if found.globals == 0 {
		errs++
		e.note("the snapshot holds no globals.sql, so its roles and grants are missing; make a new backup")
	}
	for _, name := range found.bad {
		e.note("%s is damaged or incomplete; make a new backup", name)
	}
	e.outcome.VerifyErrors = &errs
	if errs > 0 {
		return
	}
	e.outcome.State = "succeeded"
	e.note("%d database dumps and the roles were read to their end; nothing was restored", found.dumps)
}

// restic runs restic with its standard output alone going to out.
func (e *engineRun) restic(ctx context.Context, args []string, out io.Writer) (int, error) {
	if err := e.binary(Restic); err != nil {
		e.note("restic: %v", err)
		return -1, err
	}
	return e.o.exec.run(ctx, engineCmd{Path: Restic, Args: args, Env: e.resticEnv(), Out: out, Err: &lineWriter{tail: e.out}})
}

type snapshotFiles struct {
	// The files of the list (path without its first slash, size) that were not read yet.
	listed         map[string]int64
	dumps, globals int
	bad            []string
}

// list takes one line of restic ls --json.
func (f *snapshotFiles) list(line string) {
	var n struct {
		Type string `json:"type"`
		Path string `json:"path"`
		Size int64  `json:"size"`
	}
	if json.Unmarshal([]byte(line), &n) == nil && n.Type == "file" {
		f.listed[strings.TrimLeft(n.Path, "/")] = n.Size
	}
}

func (e *engineRun) readSnapshot(ctx context.Context, r io.Reader, found *snapshotFiles) error {
	files := tar.NewReader(r)
	for {
		h, err := files.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		file := strings.TrimLeft(h.Name, "/")
		size, ok := found.listed[file]
		if !ok {
			// Then the list was not understood, and it cannot say that nothing is missing.
			return errors.New("a file of the snapshot is not on its list")
		}
		if size == h.Size {
			delete(found.listed, file)
		}
		name := path.Base(h.Name)
		switch {
		case name == "globals.sql":
			found.globals++
			end := &lastBytes{n: 4096}
			if _, err := io.Copy(end, files); err != nil {
				return err
			}
			if !bytes.Contains(end.b, globalsEnd) {
				found.bad = append(found.bad, name)
			}
		case strings.HasSuffix(name, ".dump"):
			found.dumps++
			// As a script to nowhere, pg_restore unpacks every row of a dump; --list reads its head only.
			body := &seenError{r: files}
			restore := e.rec.PostgresBin + "/pg_restore"
			if e.binary(restore) != nil {
				return errRestoreStopped
			}
			// Its messages name objects of the database: they never reach an excerpt.
			code, err := e.o.exec.run(ctx, engineCmd{Path: restore, Args: []string{"--file=/dev/null"}, In: body, Out: io.Discard})
			if body.err != nil {
				return body.err
			}
			// pg_restore answers with 0 or 1; anything else (a signal, a missing library) is no answer.
			if err != nil || code != 0 && code != 1 {
				return errRestoreStopped
			}
			if code != 0 {
				found.bad = append(found.bad, dumpName(name))
			}
		}
	}
}

// dumpName is a dump's name as an excerpt may show it: the snapshot is not trusted.
func dumpName(name string) string {
	if safeDatabaseRE.MatchString(strings.TrimSuffix(name, ".dump")) {
		return name
	}
	return "a dump"
}

// lastBytes keeps the end of what is written to it.
type lastBytes struct {
	n int
	b []byte
}

func (l *lastBytes) Write(p []byte) (int, error) {
	l.b = append(l.b, p[max(0, len(p)-l.n):]...)
	l.b = l.b[max(0, len(l.b)-l.n):]
	return len(p), nil
}

// seenError remembers a read error that is not the end: the source failed, not its reader.
type seenError struct {
	r   io.Reader
	err error
}

func (s *seenError) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		s.err = err
	}
	return n, err
}
