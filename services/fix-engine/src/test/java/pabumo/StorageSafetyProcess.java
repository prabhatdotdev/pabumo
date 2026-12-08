package pabumo;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.DriverManager;

/** Separate JVMs exercise real SQLite recovery and OS locks, using only test-supplied directories. */
public final class StorageSafetyProcess {
    public static void main(String[] args) throws Exception {
        String action = args[0];
        Path data = Path.of(args[1]);
        if (action.equals("hold") || action.equals("open")) {
            try (SQLiteStore store = new SQLiteStore(data, new ObjectMapper().createObjectNode().put("senderCompId", "STABLE"))) {
                if (action.equals("hold")) store.saveConfiguration(new ObjectMapper().createObjectNode().put("senderCompId", "HELD"));
                Files.writeString(Path.of(args[2]), "ready");
                if (action.equals("hold")) System.in.read();
            }
            return;
        }
        Class.forName("org.sqlite.JDBC");
        // Intentionally skip close/shutdown: a normal close would roll back or checkpoint the fixture.
        var connection = DriverManager.getConnection("jdbc:sqlite:" + data.resolve("pabumo.db"));
        var sql = connection.createStatement();
        sql.execute("PRAGMA synchronous=FULL");
        if (action.equals("rollback")) {
            sql.execute("PRAGMA journal_mode=DELETE");
            sql.execute("PRAGMA cache_size=1");
            sql.execute("PRAGMA cache_spill=ON");
            sql.execute("CREATE TABLE recovery_padding(value BLOB)");
            connection.setAutoCommit(false);
            sql.execute("UPDATE app_config SET payload='{\"senderCompId\":\"UNCOMMITTED\"}'");
            sql.execute("UPDATE config_profiles SET payload='{\"senderCompId\":\"UNCOMMITTED\"}'");
            try (var insert = connection.prepareStatement("INSERT INTO recovery_padding VALUES(?)")) {
                insert.setBytes(1, new byte[8192]);
                for (int index = 0; index < 32; index++) insert.executeUpdate();
            }
        } else if (action.equals("wal")) {
            sql.execute("PRAGMA journal_mode=WAL");
            sql.execute("PRAGMA wal_autocheckpoint=0");
            connection.setAutoCommit(false);
            sql.execute("UPDATE app_config SET payload='{\"senderCompId\":\"WAL-COMMITTED\"}'");
            sql.execute("UPDATE config_profiles SET payload='{\"senderCompId\":\"WAL-COMMITTED\"}'");
            connection.commit();
        } else throw new IllegalArgumentException("Unknown storage fixture action");
        Runtime.getRuntime().halt(0);
    }
}
