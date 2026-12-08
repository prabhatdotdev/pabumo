package pabumo;

import org.apache.mina.core.buffer.IoBuffer;
import org.apache.mina.core.session.IoSession;
import org.apache.mina.core.filterchain.IoFilterAdapter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

/** Inspect framing before the FIX decoder can accumulate an unbounded body. */
final class FixFrameLimit extends IoFilterAdapter {
    static final int MAX_FRAME_BYTES = 256 * 1024;
    private static final byte[] PREFIX = "8=FIX.4.4\u00019=".getBytes(StandardCharsets.US_ASCII);
    private int prefixOffset;
    private int digits;
    private int bodyLength;
    private int remaining;

    @Override public void messageReceived(NextFilter next, IoSession session, Object message) throws Exception {
        if (message instanceof IoBuffer input) {
            // Leave the original buffer untouched for the existing codec, including TLS plaintext.
            IoBuffer bytes = input.duplicate();
            while (bytes.hasRemaining()) {
                if (remaining > 0) {
                    int count = Math.min(remaining, bytes.remaining());
                    bytes.position(bytes.position() + count);
                    remaining -= count;
                    continue;
                }
                int value = bytes.get() & 0xff;
                if (prefixOffset < PREFIX.length) {
                    if (value != PREFIX[prefixOffset++]) throw rejected();
                } else if (value == 1) {
                    if (digits == 0 || PREFIX.length + digits + 1 + bodyLength + 7 > MAX_FRAME_BYTES) throw rejected();
                    remaining = bodyLength + 7; // BodyLength excludes the fixed 10=ddd<SOH> trailer.
                    prefixOffset = digits = bodyLength = 0;
                } else {
                    if (value < '0' || value > '9' || ++digits > 10
                            || bodyLength > (MAX_FRAME_BYTES - (value - '0')) / 10) throw rejected();
                    bodyLength = bodyLength * 10 + value - '0';
                }
            }
        }
        next.messageReceived(session, message);
    }

    private static IOException rejected() {
        return new IOException("FIX frame rejected: invalid framing or exceeds 262144-byte limit");
    }
}
