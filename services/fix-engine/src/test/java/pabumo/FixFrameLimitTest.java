package pabumo;

import org.apache.mina.core.buffer.IoBuffer;
import org.apache.mina.core.filterchain.IoFilter.NextFilter;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

class FixFrameLimitTest {
    private final AtomicInteger forwarded = new AtomicInteger();
    private final NextFilter next = (NextFilter) Proxy.newProxyInstance(NextFilter.class.getClassLoader(), new Class<?>[]{NextFilter.class},
            (proxy, method, args) -> { if (method.getName().equals("messageReceived")) forwarded.incrementAndGet(); return null; });

    @Test void rejectsOversizeOverflowAndEndlessLengthBeforeBodyArrives() throws Exception {
        for (String length : new String[]{"262144", "99999999999999999999", "00000000000", "-1", ""}) {
            FixFrameLimit guard = new FixFrameLimit();
            feed(guard, "8=FIX.4.4\u00019=");
            assertThrows(IOException.class, () -> feed(guard, length + '\u0001'), length);
            assertEquals(1, forwarded.getAndSet(0), "Offending fragment must not reach the decoder");
        }
    }

    @Test void acceptsExactLimitAndFragmentedHeadersAndBodiesWithoutChangingBuffers() throws Exception {
        // Header: 12-byte prefix, six digits and SOH, then seven-byte checksum.
        String frame = frame("x".repeat(FixFrameLimit.MAX_FRAME_BYTES - 26));
        assertEquals(FixFrameLimit.MAX_FRAME_BYTES, frame.length());
        FixFrameLimit guard = new FixFrameLimit();
        for (int start = 0; start < frame.length(); start += 13)
            feed(guard, frame.substring(start, Math.min(start + 13, frame.length())));
        feed(guard, frame("35=0\u0001"));
        assertTrue(forwarded.get() > 1);
    }

    @Test void acceptsCoalescedFramesLeadingZerosAndEmbeddedDataDelimiters() throws Exception {
        String data = "8=FIX.4.4\u00019=999999999\u0001";
        String body = "35=j\u000195=" + data.length() + "\u000196=" + data + '\u0001';
        String frame = "8=FIX.4.4\u00019=000" + body.length() + '\u0001' + body + "10=000\u0001";
        feed(new FixFrameLimit(), frame);
        String burst = frame("35=0\u0001").repeat(12_000);
        assertTrue(burst.length() > FixFrameLimit.MAX_FRAME_BYTES);
        feed(new FixFrameLimit(), burst);
        assertEquals(2, forwarded.get());
    }

    @Test void malformedAndIncompletePrefixesCannotAccumulateAcrossReads() throws Exception {
        FixFrameLimit guard = new FixFrameLimit();
        feed(guard, "8=FIX.");
        assertThrows(IOException.class, () -> feed(guard, "4.2\u00019=5\u0001"));
        feed(new FixFrameLimit(), frame("35=0\u0001")); // A new connection starts fresh.
        assertEquals(2, forwarded.get());
    }

    private void feed(FixFrameLimit guard, String data) throws Exception {
        IoBuffer buffer = IoBuffer.wrap(data.getBytes(StandardCharsets.ISO_8859_1));
        guard.messageReceived(next, null, buffer);
        assertEquals(0, buffer.position());
    }
    private static String frame(String body) {
        return "8=FIX.4.4\u00019=" + body.length() + '\u0001' + body + "10=000\u0001";
    }
}
