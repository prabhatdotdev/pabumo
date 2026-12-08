package pabumo;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Temporary self-signed certificates: valid host, wrong host, and mutual TLS client. */
final class TlsFixture {
    static final String PASSWORD = "temporary-test-password";
    private final Path directory;

    TlsFixture(Path directory) throws Exception {
        this.directory = Files.createDirectories(directory);
        certificate("server", "dns:localhost,ip:127.0.0.1");
        certificate("wrong-host", "dns:unrelated.invalid");
        certificate("client", "dns:test-client");
    }

    Path keyStore(String name) { return directory.resolve(name + ".p12"); }
    Path trustStore(String name) { return directory.resolve("trust-" + name + ".p12"); }

    Map<String, String> serverSettings(String name, boolean mutual) {
        return Map.of("SocketUseSSL", "Y", "SocketKeyStore", keyStore(name).toString(),
                "SocketKeyStorePassword", PASSWORD, "KeyStoreType", "PKCS12",
                "SocketTrustStore", trustStore("client").toString(),
                "SocketTrustStorePassword", PASSWORD, "TrustStoreType", "PKCS12",
                "NeedClientAuth", mutual ? "Y" : "N");
    }

    private void certificate(String name, String subjectNames) throws Exception {
        keytool("-genkeypair", "-alias", name, "-keyalg", "RSA", "-keysize", "2048", "-validity", "2",
                "-dname", "CN=" + name, "-ext", "SAN=" + subjectNames, "-storetype", "PKCS12",
                "-keystore", keyStore(name).toString(), "-storepass", PASSWORD, "-keypass", PASSWORD, "-noprompt");
        Path certificate = directory.resolve(name + ".crt");
        keytool("-exportcert", "-alias", name, "-keystore", keyStore(name).toString(), "-storepass", PASSWORD,
                "-rfc", "-file", certificate.toString());
        keytool("-importcert", "-alias", name, "-file", certificate.toString(), "-storetype", "PKCS12",
                "-keystore", trustStore(name).toString(), "-storepass", PASSWORD, "-noprompt");
    }

    private void keytool(String... arguments) throws Exception {
        List<String> command = new ArrayList<>();
        command.add(Path.of(System.getProperty("java.home"), "bin", "keytool").toString());
        command.addAll(List.of(arguments));
        Process process = new ProcessBuilder(command).redirectErrorStream(true).start();
        boolean finished = process.waitFor(15, TimeUnit.SECONDS);
        if (!finished) process.destroyForcibly();
        assertTrue(finished, "keytool fixture generation timed out");
        assertEquals(0, process.exitValue(), new String(process.getInputStream().readAllBytes()));
    }
}
