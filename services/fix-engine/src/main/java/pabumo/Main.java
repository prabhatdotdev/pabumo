package pabumo;

import java.nio.file.Path;
import java.util.concurrent.CountDownLatch;

public final class Main {
    private Main() { }
    public static void main(String[] args) throws Exception {
        Path data = Path.of("engine-data");
        int port = 8080;
        for (int i = 0; i < args.length; i++) {
            if (args[i].equals("--data-dir") && i + 1 < args.length) data = Path.of(args[++i]);
            else if (args[i].equals("--port") && i + 1 < args.length) port = Integer.parseInt(args[++i]);
            else throw new IllegalArgumentException("Usage: java -jar pabumo-engine-0.1.0.jar [--data-dir PATH] [--port PORT]");
        }
        FixEngineService service = new FixEngineService(data);
        service.startHttp(port);
        Runtime.getRuntime().addShutdownHook(new Thread(service::close));
        System.out.println("Pabumo FIX engine listening at http://127.0.0.1:" + service.httpPort());
        new CountDownLatch(1).await();
    }
}
