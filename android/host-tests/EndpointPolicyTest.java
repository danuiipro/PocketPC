import com.pocketpc.companion.EndpointPolicy;

public final class EndpointPolicyTest {
    private static void expect(String input, String expected) {
        String actual = EndpointPolicy.normalize(input);
        if (!expected.equals(actual)) throw new AssertionError(input + " => " + actual);
    }
    private static void reject(String input) {
        try { EndpointPolicy.normalize(input); }
        catch (IllegalArgumentException expected) { return; }
        throw new AssertionError("Accepted unsafe endpoint: " + input);
    }
    public static void main(String[] args) {
        expect(" HTTPS://PC.example.net:443/ ", "https://pc.example.net");
        expect("https://100.64.0.2:4173", "https://100.64.0.2:4173");
        expect("https://192.168.1.10", "https://192.168.1.10");
        for (String value : new String[]{
                "", "http://pc.example.net", "file:///private", "javascript:alert(1)",
                "https://name:password@pc.example.net", "https://pc.example.net/path",
                "https://pc.example.net?token=test", "https://pc.example.net#fragment",
                "https://pc.example.net:0", "https://pc.example.net:65536",
                "https://pc.example.net:", "https://pc.example.net:0443",
                "https://999.1.1.1", "https://010.0.0.1", "https://127.1", "https://0x7f000001", "https://0x7f.0.0.1", "https://pc.123",
                "https://pc..example.net", "https://pc.example.net.", "https://[::1]",
                "https://pc.example.net\\@untrusted.example", "https://pc.example.net/%2e%2e",
                "https://pc.example.net\nhttps://untrusted.example"
        }) reject(value);
        if (!EndpointPolicy.workspace("https://pc.test").equals("https://pc.test/")) throw new AssertionError();
        if (!EndpointPolicy.connectionCheck("https://pc.test").equals("https://pc.test/connect")) throw new AssertionError();
        if (!EndpointPolicy.cloudLibrary("https://cloud.test").equals("https://cloud.test/offline-files")) throw new AssertionError();
        if (!EndpointPolicy.reachability("https://pc.test").equals("https://pc.test/api/reachability")) throw new AssertionError();
        if (!EndpointPolicy.cloudReachability("https://cloud.test").equals("https://cloud.test/v1/reachability")) throw new AssertionError();
        if (!EndpointPolicy.importWorkspace("https://PC.test:4173/connect").equals("https://pc.test:4173")) throw new AssertionError();
        for (String input : new String[]{"http://pc.test/connect", "https://pc.test/connect?key=unsafe",
                "https://pc.test/connect#token", "https://key@pc.test/connect", "https://pc.test/other",
                "https://pc.test/%63onnect", "https://pc.test:0443/connect"}) {
            try { EndpointPolicy.importWorkspace(input); throw new AssertionError("Accepted invalid setup link"); }
            catch (IllegalArgumentException expected) {}
        }
        System.out.println("Android endpoint policy tests passed.");
    }
}
