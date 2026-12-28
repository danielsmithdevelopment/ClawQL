{
	auto_https off
}

:23042 {
	reverse_proxy console:3040 console-2:3040 {
		lb_policy round_robin
		header_down X-Journey-Upstream {http.reverse_proxy.upstream.hostport}
	}
}

:28082 {
	reverse_proxy gateway:8080 gateway-2:8080 {
		lb_policy round_robin
		header_down X-Journey-Upstream {http.reverse_proxy.upstream.hostport}
	}
}

:443 {
	tls /certs/cert.pem /certs/key.pem
	reverse_proxy console:3040 console-2:3040 {
		lb_policy round_robin
		header_down X-Journey-Upstream {http.reverse_proxy.upstream.hostport}
	}
}
