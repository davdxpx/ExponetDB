package agentupdate

// Paths lists every place outside its own two directories where an
// installation puts a link, on a host.
func Paths() []string {
	var out []string
	for _, l := range fixedLinks {
		out = append(out, l[0])
	}
	for _, links := range [][][2]string{guardEnableLinks, agentEnableLinks} {
		for _, l := range links {
			out = append(out, l[0])
		}
	}
	return out
}
