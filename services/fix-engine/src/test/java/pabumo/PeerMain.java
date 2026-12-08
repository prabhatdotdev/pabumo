package pabumo;

import java.util.concurrent.CountDownLatch;

/** Loopback-only counterparty for the browser's real FIX integration smoke check. */
public final class PeerMain {
    public static void main(String[] args) throws Exception {
        int port = args.length == 0 ? 9876 : Integer.parseInt(args[0]);
        FixPeer peer = new FixPeer(port);
        peer.printMessages = true;
        Runtime.getRuntime().addShutdownHook(new Thread(peer::close));
        peer.start();
        System.out.println("FIX counterparty acceptor at 127.0.0.1:" + port + " (COUNTERPARTY -> PABUMO)");
        new CountDownLatch(1).await();
    }
}
