package app.stoa;

import android.icu.text.IDNA;

import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * The host of a special URL as the WHATWG URL Standard's host parser reads it, which the Server
 * list (`launcher.html`) and the WebView use: its serialization, or null where that parser fails.
 * The Server list stores and compares origins in this form, and offers an invitation only when the
 * page's `URL` can read it.
 */
final class WebHost {
    /** The URL Standard's forbidden domain code points: forbidden host code points, C0 controls, `%` and DEL. */
    private static final Pattern FORBIDDEN_DOMAIN = Pattern.compile("[\\x00-\\x20#%/:<>?@\\[\\\\\\]^|\\x7f]");
    /** The URL Standard's domain to ASCII: UTS #46 without CheckHyphens and VerifyDnsLength. */
    private static final IDNA UTS46 = IDNA.getUTS46Instance(
        IDNA.NONTRANSITIONAL_TO_ASCII | IDNA.CHECK_BIDI | IDNA.CHECK_CONTEXTJ);

    private WebHost() {}

    /** The serialized host, or null. `host` is a URL's host before percent-decoding. */
    static String parse(String host) {
        if (host == null || host.isEmpty()) return null;
        if (host.startsWith("[")) {
            if (!host.endsWith("]")) return null;
            int[] address = ipv6(host.substring(1, host.length() - 1));
            return address == null ? null : "[" + serializeIpv6(address) + "]";
        }
        // A percent-encoded host would need decoding first; no Server address has one.
        if (host.indexOf('%') >= 0) return null;
        String ascii = domainToAscii(host);
        if (ascii == null || FORBIDDEN_DOMAIN.matcher(ascii).find()) return null;
        if (!endsInANumber(ascii)) return ascii;
        Long address = ipv4(ascii);
        return address == null ? null : serializeIpv4(address);
    }

    private static String domainToAscii(String domain) {
        boolean ascii = domain.chars().allMatch(c -> c < 0x80);
        String lower = domain.toLowerCase(Locale.ROOT);
        if (ascii && !lower.startsWith("xn--") && !lower.contains(".xn--")) return lower;
        IDNA.Info info = new IDNA.Info();
        StringBuilder result = UTS46.nameToASCII(domain, new StringBuilder(), info);
        // The URL Standard sets CheckHyphens and VerifyDnsLength to false; ICU always checks them.
        for (IDNA.Error error : info.getErrors()) {
            switch (error) {
                case HYPHEN_3_4, LEADING_HYPHEN, TRAILING_HYPHEN, EMPTY_LABEL, LABEL_TOO_LONG,
                    DOMAIN_NAME_TOO_LONG -> {}
                default -> {
                    return null;
                }
            }
        }
        return result.length() == 0 ? null : result.toString();
    }

    private static boolean endsInANumber(String domain) {
        List<String> parts = new ArrayList<>(Arrays.asList(domain.split("\\.", -1)));
        if (parts.get(parts.size() - 1).isEmpty()) {
            if (parts.size() == 1) return false;
            parts.remove(parts.size() - 1);
        }
        String last = parts.get(parts.size() - 1);
        if (!last.isEmpty() && last.chars().allMatch(c -> c >= '0' && c <= '9')) return true;
        return ipv4Number(last) != null;
    }

    private static BigInteger ipv4Number(String input) {
        if (input.isEmpty()) return null;
        int radix = 10;
        if (input.length() >= 2 && (input.startsWith("0x") || input.startsWith("0X"))) {
            input = input.substring(2);
            radix = 16;
        } else if (input.length() >= 2 && input.startsWith("0")) {
            input = input.substring(1);
            radix = 8;
        }
        if (input.isEmpty()) return BigInteger.ZERO;
        for (int i = 0; i < input.length(); i++) {
            if (asciiDigit(input.charAt(i), radix) < 0) return null;
        }
        return new BigInteger(input, radix);
    }

    private static Long ipv4(String input) {
        List<String> parts = new ArrayList<>(Arrays.asList(input.split("\\.", -1)));
        if (parts.get(parts.size() - 1).isEmpty() && parts.size() > 1) parts.remove(parts.size() - 1);
        if (parts.size() > 4) return null;
        List<BigInteger> numbers = new ArrayList<>();
        for (String part : parts) {
            BigInteger number = ipv4Number(part);
            if (number == null) return null;
            numbers.add(number);
        }
        BigInteger byteLimit = BigInteger.valueOf(255);
        for (int i = 0; i < numbers.size() - 1; i++) {
            if (numbers.get(i).compareTo(byteLimit) > 0) return null;
        }
        BigInteger last = numbers.get(numbers.size() - 1);
        if (last.compareTo(BigInteger.valueOf(256).pow(5 - numbers.size())) >= 0) return null;
        long address = last.longValue();
        for (int i = 0; i < numbers.size() - 1; i++) {
            address += numbers.get(i).longValue() << (8 * (3 - i));
        }
        return address;
    }

    private static String serializeIpv4(long address) {
        return (address >>> 24) + "." + ((address >>> 16) & 0xff) + "." + ((address >>> 8) & 0xff)
            + "." + (address & 0xff);
    }

    /** The URL Standard's IPv6 parser. */
    private static int[] ipv6(String input) {
        int[] address = new int[8];
        int pieceIndex = 0;
        int compress = -1;
        int pointer = 0;
        int length = input.length();
        if (pointer < length && input.charAt(pointer) == ':') {
            if (pointer + 1 >= length || input.charAt(pointer + 1) != ':') return null;
            pointer += 2;
            pieceIndex++;
            compress = pieceIndex;
        }
        while (pointer < length) {
            if (pieceIndex == 8) return null;
            if (input.charAt(pointer) == ':') {
                if (compress != -1) return null;
                pointer++;
                pieceIndex++;
                compress = pieceIndex;
                continue;
            }
            int value = 0;
            int digits = 0;
            while (digits < 4 && pointer < length && asciiDigit(input.charAt(pointer), 16) >= 0) {
                value = value * 0x10 + asciiDigit(input.charAt(pointer), 16);
                pointer++;
                digits++;
            }
            if (pointer < length && input.charAt(pointer) == '.') {
                if (digits == 0) return null;
                pointer -= digits;
                if (pieceIndex > 6) return null;
                int numbersSeen = 0;
                while (pointer < length) {
                    int ipv4Piece = -1;
                    if (numbersSeen > 0) {
                        if (input.charAt(pointer) == '.' && numbersSeen < 4) pointer++;
                        else return null;
                    }
                    if (pointer >= length || !isAsciiDigit(input.charAt(pointer))) return null;
                    while (pointer < length && isAsciiDigit(input.charAt(pointer))) {
                        int number = input.charAt(pointer) - '0';
                        if (ipv4Piece == -1) ipv4Piece = number;
                        else if (ipv4Piece == 0) return null;
                        else ipv4Piece = ipv4Piece * 10 + number;
                        if (ipv4Piece > 255) return null;
                        pointer++;
                    }
                    address[pieceIndex] = address[pieceIndex] * 0x100 + ipv4Piece;
                    numbersSeen++;
                    if (numbersSeen == 2 || numbersSeen == 4) pieceIndex++;
                }
                if (numbersSeen != 4) return null;
                break;
            } else if (pointer < length && input.charAt(pointer) == ':') {
                pointer++;
                if (pointer >= length) return null;
            } else if (pointer < length) {
                return null;
            }
            address[pieceIndex] = value;
            pieceIndex++;
        }
        if (compress != -1) {
            int swaps = pieceIndex - compress;
            pieceIndex = 7;
            while (pieceIndex != 0 && swaps > 0) {
                int swapped = address[pieceIndex];
                address[pieceIndex] = address[compress + swaps - 1];
                address[compress + swaps - 1] = swapped;
                pieceIndex--;
                swaps--;
            }
        } else if (pieceIndex != 8) {
            return null;
        }
        return address;
    }

    private static boolean isAsciiDigit(char c) {
        return c >= '0' && c <= '9';
    }

    /** The value of an ASCII digit in `radix` (up to 16), or -1; `Character.digit` takes others. */
    private static int asciiDigit(char c, int radix) {
        return c < 0x80 ? Character.digit(c, radix) : -1;
    }

    /** The URL Standard's IPv6 serializer: lowercase hex, the first longest run of zeros as `::`. */
    private static String serializeIpv6(int[] address) {
        int compress = -1;
        int longest = 1;
        for (int i = 0; i < 8; ) {
            if (address[i] != 0) {
                i++;
                continue;
            }
            int end = i;
            while (end < 8 && address[end] == 0) end++;
            if (end - i > longest) {
                longest = end - i;
                compress = i;
            }
            i = end;
        }
        StringBuilder output = new StringBuilder();
        boolean ignore0 = false;
        for (int i = 0; i < 8; i++) {
            if (ignore0 && address[i] == 0) continue;
            ignore0 = false;
            if (compress == i) {
                output.append(i == 0 ? "::" : ":");
                ignore0 = true;
                continue;
            }
            output.append(Integer.toHexString(address[i]));
            if (i != 7) output.append(':');
        }
        return output.toString();
    }
}
