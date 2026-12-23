package agentupdate

import "path/filepath"

// Links lists every link an installation puts outside its own two directories
// on a host, with what it points to: the fixed ones and those that start the
// units.
func Links() [][2]string {
	var out [][2]string
	for _, l := range fixedLinks {
		out = append(out, [2]string{l[0], filepath.Join(DefaultLib, l[1], l[2])})
	}
	return append(append(out, guardEnableLinks...), agentEnableLinks...)
}

// Paths lists where these links lie.
func Paths() []string {
	var out []string
	for _, l := range Links() {
		out = append(out, l[0])
	}
	return out
}
