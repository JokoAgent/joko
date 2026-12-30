package app.joko.test.terminalreader;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.widget.Button;
import java.io.InputStream;
import java.security.MessageDigest;

/** Enabled only for the test chooser. No network, storage or clipboard access. */
public final class QrReceiver extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        Button read = new Button(this);
        read.setText("Read shared QR");
        read.setAllCaps(false);
        read.setEnabled(false);
        setContentView(read);
        Intent share = getIntent();
        Uri uri = share.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
        if (!Intent.ACTION_SEND.equals(share.getAction()) || !"image/jpeg".equals(share.getType())
                || uri == null || !"content".equals(uri.getScheme())
                || !"app.joko.mobile.SharingFileProvider".equals(uri.getAuthority())
                || uri.getLastPathSegment() == null || !uri.getLastPathSegment().matches("qr-[a-f0-9-]{36}[.]jpg")
                || (share.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) == 0
                || (share.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0
                || share.hasExtra(Intent.EXTRA_TEXT)) {
            read.setText("Unexpected QR grant");
            return;
        }
        // Do not open or cache a descriptor while the chooser is returning.
        read.postDelayed(() -> read.setEnabled(true), 2000);
        read.setOnClickListener(view -> {
            read.setEnabled(false);
            try (InputStream input = getContentResolver().openInputStream(uri)) {
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                byte[] buffer = new byte[4096];
                int total = 0, count;
                while ((count = input.read(buffer)) != -1) {
                    total += count;
                    if (total > 1024 * 1024) throw new IllegalStateException();
                    digest.update(buffer, 0, count);
                }
                StringBuilder hex = new StringBuilder();
                for (byte value : digest.digest()) hex.append(String.format("%02x", value & 255));
                read.setText("Received " + hex);
            } catch (Exception failure) {
                read.setText("QR read failed");
            }
        });
    }
}
