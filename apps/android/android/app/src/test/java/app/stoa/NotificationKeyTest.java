package app.stoa;

import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.interfaces.RSAPrivateCrtKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.RSAPublicKeySpec;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class NotificationKeyTest {
    /** A key pair and a notification the Server's Rust sealing produced for it. */
    static final String PRIVATE = "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC/t3oFQvwjHLJGfw7qnXIPZMOR5yme3FLN5z5WUm"
        + "xRQqR2Gc3LOZcadc4QfhQ6HBPC+o6mwNEoVhFXSC7itdce01eqdiNglGmvclcsbp+MnUm/OP8I7WlSUFKbodq4cfFE"
        + "/Hn5o+b8bRM946wuM8j3ESjHgzDmzY/0C4MAa3UafOmAIFlFyBhrHLZ4b9FuxQVOA5+pXvNrer9JJtnA0qqK1XKdHw"
        + "q0cQPy67xo6FBrc9Yr4pivkeMJEMWcsghQgE4BZx+d8ExMIzWBA/LWTp1Y21YXfOMBoHHlQ2+TQqc3H5J4njtEEqib"
        + "mbLQ9/y+ZpDkKB/Nt8RHI6ZyDBrRNr8LAgMBAAECggEAKrGOxE4y/RS+ZLGV3kx6oo/zd3HtlFmHPSBCgxGu2nfHTR"
        + "+Y8ylbi4Jxhb21/mzTP8fxbZQh3+Quz2udOVJ6WfyBmM3fOfpDANWrMRNfh35ddm6YaOIJ4tFNXCgyn4GMU6sP9LZ5"
        + "0Xvu3Yjuhol0twSEus1t3fAoHxZTMYw8k02cOJyfagi7930RQ/onCVxmm8QFJkDFPmU+RjxXLd2NqdmSVzJQd6qfF6"
        + "vckypp0A5tmFgJDxKl0CTueVV9PyIw+Im8L7uzw3/fR7Bx4D0JhuC8WPDvazBc5aBI14/OeOlYRsomRcC/t7gNhJLb"
        + "LVbVFc9DDzAiRWVYDD5YiN75QQKBgQDhbcnMVgub2kSCjtYVhbAK+ZYY3i9pcAjYkFCMIFH8T6R2++uo5Gy7PuCjtC"
        + "mxDrrhFxX0HhXqhtZDovbfzhH0XZMZPc3pG+99uQlwH1baBn+23gGtSy8k6DxsNjHAOJGoW+Tz+mUP7yAntz+XI7Qz"
        + "GRFomg/LqcOJY7DPPh3DQQKBgQDZt03FWFjqeQ78uCv9SzTinJRzgLMqZjClc+9D7plnZydDD2O/hCIpCXNYpFgYul"
        + "ezDX3H5wcCpGcRdH3Mhen8K2OcQz8aFU88DkCGFo7oadBubDsVOY43H7hTTwWfefmacHTQv5ib+NNLtuE6RCQnvRpC"
        + "3OnI/+RCLgUM/CrLSwKBgQCyHLG17kJr2NAKq9rA1IkckskiSuMBFtEWcygBH0RH65FRpYg0QI8cfvi0v5O1XqMPV9"
        + "Mzt1WvoOvIMwmGGWacQhcIeYmo5jaaiknHuitARqRAEzcV+fJ84bVj9onmi4uij0Dd+HhDV7d7SdFHlKE7QlI76IYU"
        + "b8ScWBUKGdUgQQKBgAMhHV8OzAhiwRJk200CvbncIk4etXSQj3ZxWikRzuarlubh278u+Qa5+gx2IEYKt6P9N6ed7H"
        + "3fOxQHJp+/9QMI5J+kX83SLJdiZQ8IV/mDO9m6eIbvktm7/PxFkIEgUbQklalCd8EWLINUF5ysyhBAKZZ4cmvPMcq5"
        + "upzbKwpNAoGBANza+Z+VMonm34bXxtOqoOSyPO53nqhcmGoK+ZAYD1tUwTlkZ58O/qgzg7oHDFqMdsvdMIE7YVzZyd"
        + "1uaX/eSq2nliQ9ea5fOWKi5riffqTu66GxEkih6zGRqbmeqLZnKrPklibN2iJTtAVfOf2X2/5IgGWeZLUSoHUx9Ou7"
        + "7H3q";
    private static final String SEALED_KEY = "dlJmGs2Aq4CjmCttwzhkAvY0SJwZScRfgOC7_Oyjc9KXJs2LoOi0cqQU7wQv4ZG7wplhBdKrgNX2QfIele4aC6S1yI"
        + "bPdelGfrHfq_-wZHW5mDkmsCHxwgMgtqpbNIo64kEGRnaERy0JufebRdhGMLCgH0Rj5cRvJu3Na3zB65xUn_bXt7QS"
        + "lNVJZq6lAPy0Oa2tHV6VHaxhABhC6-IkehELyYDA5J0aTfg841cr6TXPRll1KBTtNv4VVzvU8zvNeDcBUvP7OlMZQ1"
        + "l-T0rRYonj3SJov8FJxBo32aiNxYSX0LbNNpbuWVfV18QKu0udEBj5iVFfGoTC20qYvrzYUw";
    private static final String SEALED = "2k6myLXQUMv4uwpGMUl4HLYddJzqM2X7mQHxNW-ruxmo0x02914SBP_uxCfdZ8MbV-w_DFIWBVZqCl7vULrRw1xcOT"
        + "kzrcZO-6DVX6eu-Sd5GVx6EZIPdw";

    static PrivateKey privateKey() throws Exception {
        return KeyFactory.getInstance("RSA")
            .generatePrivate(new PKCS8EncodedKeySpec(Base64.getDecoder().decode(PRIVATE)));
    }

    /** Seals content as the Server does, for tests that need a notification of their own. */
    static String[] seal(String id, String content) throws Exception {
        RSAPrivateCrtKey key = (RSAPrivateCrtKey) privateKey();
        PublicKey publicKey = KeyFactory.getInstance("RSA")
            .generatePublic(new RSAPublicKeySpec(key.getModulus(), key.getPublicExponent()));
        byte[] contentKey = new byte[32];
        byte[] nonce = new byte[12];
        new SecureRandom().nextBytes(contentKey);
        new SecureRandom().nextBytes(nonce);
        Cipher wrap = Cipher.getInstance("RSA/ECB/OAEPWithSHA-1AndMGF1Padding");
        wrap.init(Cipher.ENCRYPT_MODE, publicKey);
        Cipher aes = Cipher.getInstance("AES/GCM/NoPadding");
        aes.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(contentKey, "AES"), new GCMParameterSpec(128, nonce));
        aes.updateAAD(id.getBytes(StandardCharsets.UTF_8));
        byte[] ciphertext = aes.doFinal(content.getBytes(StandardCharsets.UTF_8));
        byte[] framed = new byte[nonce.length + ciphertext.length];
        System.arraycopy(nonce, 0, framed, 0, nonce.length);
        System.arraycopy(ciphertext, 0, framed, nonce.length, ciphertext.length);
        Base64.Encoder url = Base64.getUrlEncoder().withoutPadding();
        return new String[] {url.encodeToString(wrap.doFinal(contentKey)), url.encodeToString(framed)};
    }

    @Test
    public void opensWhatTheServerSealed() throws Exception {
        JSONObject content = NotificationKey.open(privateKey(), "vector-notification", SEALED_KEY, SEALED);
        assertNotNull(content);
        assertEquals("완료 · 테스트", content.getString("title"));
        assertEquals("응답 미리보기", content.getString("body"));
    }

    @Test
    public void anotherNotificationOrDamagedContentDoesNotOpen() throws Exception {
        assertNull(NotificationKey.open(privateKey(), "another-notification", SEALED_KEY, SEALED));
        assertNull(NotificationKey.open(privateKey(), "vector-notification", SEALED_KEY, SEALED.substring(1)));
        assertNull(NotificationKey.open(privateKey(), "vector-notification", "AAAA", SEALED));
    }
}
