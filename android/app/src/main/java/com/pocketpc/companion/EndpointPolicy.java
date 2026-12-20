package com.pocketpc.companion;

import java.net.URI;
import java.util.Locale;

/** Only explicit HTTPS origins can be saved or passed to the system browser. */
public final class EndpointPolicy {
    private EndpointPolicy() {}

    public static String normalize(String input) {
        if (input == null || input.length() > 512) throw invalid();
        final URI uri;
        try {
            uri = new URI(input.trim());
        } catch (Exception error) {
            throw invalid();
        }
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null
                || uri.getRawUserInfo() != null || uri.getRawQuery() != null
                || uri.getRawFragment() != null || uri.isOpaque()
                || !(uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath()))) throw invalid();
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        if (port == 0 || port > 65535 || port < -1 || !validHost(host)) throw invalid();
        String authority = host + (port == -1 ? "" : ":" + port);
        if (!authority.equalsIgnoreCase(uri.getRawAuthority())) throw invalid();
        return "https://" + host + (port == -1 || port == 443 ? "" : ":" + port);
    }

    private static boolean validHost(String host) {
        if (host.length() > 253 || host.isEmpty()) return false;
        if (host.matches("[0-9.]+")) {
            String[] parts = host.split("\\.", -1);
            if (parts.length != 4) return false;
            for (String part : parts) {
                if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return false;
            }
            return true;
        }
        String last = host.substring(host.lastIndexOf('.') + 1);
        // Browsers interpret some hexadecimal or shortened numeric hosts as IPv4.
        if (last.matches("[0-9]+|0x[0-9a-f]*")) return false;
        for (String label : host.split("\\.", -1)) {
            if (!label.matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) return false;
        }
        return true;
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Enter a trusted HTTPS address, without credentials, a path or a query.");
    }

    public static String workspace(String input) { return normalize(input) + "/"; }
    public static String connectionCheck(String input) { return normalize(input) + "/connect"; }
    public static String cloudLibrary(String input) { return normalize(input) + "/offline-files"; }
    public static String reachability(String input) { return normalize(input) + "/api/reachability"; }
    public static String cloudReachability(String input) { return normalize(input) + "/v1/reachability"; }

    /** Import only the explicitly copied, credential-free PC diagnostics link. */
    public static String importWorkspace(String input) {
        try { return normalize(input); }
        catch (IllegalArgumentException original) {
            if (input == null || input.length() > 512) throw invalid();
            try {
                URI uri = new URI(input.trim());
                if (!"https".equalsIgnoreCase(uri.getScheme()) || !"/connect".equals(uri.getRawPath())
                        || uri.getRawAuthority() == null || uri.getRawUserInfo() != null
                        || uri.getRawQuery() != null || uri.getRawFragment() != null) throw invalid();
                return normalize("https://" + uri.getRawAuthority());
            } catch (Exception error) { throw invalid(); }
        }
    }
}
