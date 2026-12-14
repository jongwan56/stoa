package app.stoa;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * The app's notification key. Each Server seals an Agent notification's title and preview to its
 * public half, so neither the Push relay nor FCM reads them; the private half never leaves Android
 * Keystore. `sealedKey` is a fresh AES-256 key wrapped with RSA-OAEP (SHA-1, MGF1-SHA-1, which
 * Keystore decrypts on every supported Android version) and `sealed` is the 12-byte nonce followed
 * by the AES-GCM ciphertext and tag, with the notification ID as associated data.
 */
final class NotificationKey {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String ALIAS = "stoa.notification";
    private static final String WRAPPING = "RSA/ECB/OAEPWithSHA-1AndMGF1Padding";
    private static final int NONCE_BYTES = 12;
    private static final int BASE64 = Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP;
    /** Tests stand in for Keystore, which Robolectric does not provide. */
    static PrivateKey testKey;

    private NotificationKey() {}

    /** The public key to register, created on first use: X.509 DER in unpadded base64url. */
    static synchronized String publicKey() throws GeneralSecurityException, java.io.IOException {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        if (!store.containsAlias(ALIAS)) {
            KeyPairGenerator generator =
                KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, KEYSTORE);
            generator.initialize(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(2048)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
                .setDigests(KeyProperties.DIGEST_SHA1, KeyProperties.DIGEST_SHA256)
                .build());
            generator.generateKeyPair();
        }
        Certificate certificate = store.getCertificate(ALIAS);
        return Base64.encodeToString(certificate.getPublicKey().getEncoded(), BASE64);
    }

    /** The sealed content of notification `id`, or null when this app cannot open it. */
    static JSONObject open(String id, String sealedKey, String sealed) {
        try {
            PrivateKey key = testKey;
            if (key == null) {
                KeyStore store = KeyStore.getInstance(KEYSTORE);
                store.load(null);
                key = (PrivateKey) store.getKey(ALIAS, null);
            }
            return key == null ? null : open(key, id, sealedKey, sealed);
        } catch (GeneralSecurityException | java.io.IOException | RuntimeException error) {
            return null;
        }
    }

    static JSONObject open(PrivateKey key, String id, String sealedKey, String sealed) {
        try {
            Cipher unwrap = Cipher.getInstance(WRAPPING);
            unwrap.init(Cipher.DECRYPT_MODE, key);
            byte[] contentKey = unwrap.doFinal(Base64.decode(sealedKey, BASE64));
            byte[] framed = Base64.decode(sealed, BASE64);
            if (framed.length <= NONCE_BYTES) return null;
            Cipher content = Cipher.getInstance("AES/GCM/NoPadding");
            content.init(Cipher.DECRYPT_MODE, new SecretKeySpec(contentKey, "AES"),
                new GCMParameterSpec(128, Arrays.copyOfRange(framed, 0, NONCE_BYTES)));
            content.updateAAD(id.getBytes(StandardCharsets.UTF_8));
            byte[] plaintext = content.doFinal(framed, NONCE_BYTES, framed.length - NONCE_BYTES);
            return new JSONObject(new String(plaintext, StandardCharsets.UTF_8));
        } catch (GeneralSecurityException | JSONException | IllegalArgumentException error) {
            return null;
        }
    }
}
