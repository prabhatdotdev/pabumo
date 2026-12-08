package pabumo;

import quickfix.*;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;

/** A separate QuickFIX/J counterparty, using its own session store and callbacks. */
final class FixPeer implements Application, AutoCloseable {
    final List<Message> applications = new CopyOnWriteArrayList<>();
    final List<Message> admin = new CopyOnWriteArrayList<>();
    final List<String> inboundWire = new CopyOnWriteArrayList<>();
    final List<String> errors = new CopyOnWriteArrayList<>();
    final AtomicInteger logons = new AtomicInteger();
    final AtomicInteger logouts = new AtomicInteger();
    final AtomicInteger logonAttempts = new AtomicInteger();
    final SessionID id;
    private final SocketAcceptor connector;
    volatile String expectedUsername;
    volatile String expectedPassword;
    volatile boolean resetLogon;
    volatile boolean answerQuotes = true;
    volatile boolean rejectQuotes;
    volatile boolean answerLists = true;
    volatile boolean printMessages;
    volatile String bid = "1.10001";
    volatile String offer = "1.10003";

    FixPeer(int port) throws Exception {
        this(port, Map.of(), "COUNTERPARTY", "PABUMO");
    }

    FixPeer(int port, Map<String, String> extra) throws Exception {
        this(port, extra, "COUNTERPARTY", "PABUMO");
    }

    FixPeer(int port, Map<String, String> extra,
            String senderCompId, String targetCompId) throws Exception {
        StringBuilder config = new StringBuilder("""
                [DEFAULT]
                ConnectionType=acceptor
                NonStopSession=Y
                HeartBtInt=1
                ReconnectInterval=1
                LogonTimeout=2
                LogoutTimeout=1
                UseDataDictionary=Y
                DataDictionary=FIX44.xml
                ResetOnLogon=N
                ResetOnLogout=N
                ResetOnDisconnect=N
                SocketTcpNoDelay=Y
                [SESSION]
                BeginString=FIX.4.4
                SenderCompID=%s
                TargetCompID=%s
                SocketAcceptAddress=127.0.0.1
                SocketAcceptPort=%s
                """.formatted(senderCompId, targetCompId, port));
        extra.forEach((key, value) -> config.append(key).append('=').append(value).append('\n'));
        SessionSettings settings = new SessionSettings(new ByteArrayInputStream(
                config.toString().getBytes(StandardCharsets.UTF_8)));
        id = settings.sectionIterator().next();
        LogFactory logs = session -> new Log() {
            public void clear() {}
            public void onIncoming(String message) { inboundWire.add(message); }
            public void onOutgoing(String message) {}
            public void onEvent(String message) {}
            public void onErrorEvent(String message) { errors.add(message); }
        };
        MessageStoreFactory store = extra.containsKey("FileStorePath") ? new FileStoreFactory(settings) : new MemoryStoreFactory();
        connector = new SocketAcceptor(this, store, settings, logs, new DefaultMessageFactory());
    }

    void start() throws ConfigError { connector.start(); }

    void send(Message message) throws SessionNotFound {
        if (!Session.sendToTarget(message, id)) throw new IllegalStateException("Peer could not send FIX message");
    }

    boolean loggedOn() {
        Session session = Session.lookupSession(id);
        return session != null && session.isLoggedOn();
    }

    void disconnect() throws Exception { Session.lookupSession(id).disconnect("Integration test disconnect", false); }

    List<Message> messages(String type, String requestId) {
        return applications.stream().filter(message -> {
            try {
                return type.equals(message.getHeader().getString(35))
                        && requestId.equals(message.getString(131));
            } catch (FieldNotFound ignored) { return false; }
        }).toList();
    }

    static Message request(String requestId, String... symbols) {
        Message message = new Message();
        message.getHeader().setString(35, "R");
        if (requestId != null) message.setString(131, requestId);
        for (String symbol : symbols) {
            Group group = new Group(146, 55, new int[]{55, 537, 54, 38, 15, 0});
            group.setString(55, symbol);
            message.addGroup(group);
        }
        return message;
    }

    static Message listStatus(String listId) {
        Message response = new Message();
        response.getHeader().setString(35, "N");
        response.setString(66, listId);
        response.setInt(429, 2);
        response.setInt(82, 1);
        response.setInt(431, 6);
        response.setInt(83, 1);
        response.setInt(68, 1);
        Group order = new Group(73, 11, new int[]{11, 14, 39, 151, 84, 6, 0});
        order.setString(11, "LIST-ORDER-1");
        order.setString(14, "0");
        order.setString(39, "4");
        order.setString(151, "0");
        order.setString(84, "250.5");
        order.setString(6, "0");
        response.addGroup(order);
        return response;
    }

    public void onCreate(SessionID session) {}
    public void onLogon(SessionID session) { logons.incrementAndGet(); }
    public void onLogout(SessionID session) { logouts.incrementAndGet(); }
    public void toApp(Message message, SessionID session) {}
    public void toAdmin(Message message, SessionID session) {
        try {
            if ("A".equals(message.getHeader().getString(35))) {
                if (resetLogon) message.setBoolean(141, true);
            }
        } catch (FieldNotFound e) { throw new IllegalStateException(e); }
    }
    public void fromAdmin(Message message, SessionID session) throws FieldNotFound, RejectLogon {
        admin.add(message);
        if ("A".equals(message.getHeader().getString(35))) {
            logonAttempts.incrementAndGet();
            if (expectedUsername != null && (!message.isSetField(553) || !expectedUsername.equals(message.getString(553)))) throw new RejectLogon("Username rejected by test counterparty");
            if (expectedPassword != null && (!message.isSetField(554) || !expectedPassword.equals(message.getString(554)))) throw new RejectLogon("Password rejected by test counterparty");
        }
    }
    public void fromApp(Message message, SessionID session) throws FieldNotFound {
        applications.add(message);
        if (printMessages) System.out.println("Received FIX " + message.getHeader().getString(35)
                + " QuoteReqID=" + (message.isSetField(131) ? message.getString(131) : "<none>")
                + " ListID=" + (message.isSetField(66) ? message.getString(66) : "<none>"));
        if (answerLists && "K".equals(message.getHeader().getString(35))) {
            try { send(listStatus(message.getString(66))); }
            catch (SessionNotFound e) { throw new IllegalStateException(e); }
        }
        if (!answerQuotes || !"R".equals(message.getHeader().getString(35))) return;
        String requestId = message.getString(131);
        try {
            boolean unknown = message.getGroups(146).stream().anyMatch(group -> {
                try { return !Set.of("EUR/USD", "GBP/USD").contains(group.getString(55)); }
                catch (FieldNotFound e) { return true; }
            });
            if (rejectQuotes || unknown) {
                Message reject = new Message();
                reject.getHeader().setString(35, "AG");
                reject.setString(131, requestId);
                reject.setInt(658, unknown ? 1 : 99);
                reject.setString(58, unknown ? "Unknown symbol" : "Counterparty test rejection");
                for (Group group : message.getGroups(146)) {
                    Group instrument = new Group(146, 55);
                    instrument.setString(55, group.getString(55));
                    reject.addGroup(instrument);
                }
                send(reject);
            } else {
                for (Group group : message.getGroups(146)) {
                    Message quote = new Message();
                    quote.getHeader().setString(35, "S");
                    quote.setString(131, requestId);
                    quote.setString(117, "PEER-" + requestId + "-" + group.getString(55));
                    quote.setInt(537, 0);
                    quote.setString(55, group.getString(55));
                    quote.setString(132, bid);
                    quote.setString(133, offer);
                    quote.setString(134, "250.5");
                    quote.setString(135, "500");
                    send(quote);
                }
            }
        } catch (SessionNotFound e) { throw new IllegalStateException(e); }
    }

    public void close() { connector.stop(true); }
}
