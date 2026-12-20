package com.pocketpc.companion;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.ClipboardManager;
import android.content.ClipData;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URL;
import java.net.UnknownHostException;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.NoRouteToHostException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;

public final class MainActivity extends Activity {
    private static final int BACKGROUND = Color.rgb(38, 41, 36);
    private static final int FOREGROUND = Color.rgb(244, 245, 235);
    private static final int MUTED = Color.rgb(194, 199, 183);
    private static final int ACCENT = Color.rgb(204, 237, 156);

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private EditText pc, cloud;
    private TextView status;
    private Button pcCheck, cloudCheck;
    private SharedPreferences endpoints;
    private long probeGeneration = 0;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        endpoints = getSharedPreferences("connection_profiles", MODE_PRIVATE);

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BACKGROUND);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(22), dp(24), dp(22), dp(24));
        scroll.addView(content);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        setContentView(scroll);
        scroll.requestApplyInsets();

        content.addView(text("PocketPC", 32, FOREGROUND));
        content.addView(text("Your private workspace", 17, MUTED));
        heading(content, "My PC");
        pc = input(content, "https://pc.example.net:4173", endpoints.getString("pc", ""));
        content.addView(action("Paste PC setup link", false, this::importPcLink));
        content.addView(action("Open workspace", true, () -> openPc(false)));
        pcCheck = action("Check PC connection", false, () -> checkEndpoint(pc, false));
        content.addView(pcCheck);
        content.addView(action("Open browser diagnostics", false, () -> openPc(true)));

        heading(content, "Cloud library");
        cloud = input(content, "https://cloud.example.net", endpoints.getString("cloud", ""));
        content.addView(action("Open cloud library", true, this::openCloud));
        cloudCheck = action("Check cloud connection", false, () -> checkEndpoint(cloud, true));
        content.addView(cloudCheck);

        heading(content, "Connection profiles");
        content.addView(action("Save addresses", false, this::saveEndpoints));
        content.addView(action("Forget saved addresses", false, this::confirmForget));
        status = text("Enter the trusted HTTPS endpoint for your authorized private network.", 15, MUTED);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        content.addView(status);
        content.addView(text("PocketPC opens the existing workspace in your browser, where passkeys, file transfers and cloud access are handled. This companion stores addresses only—not login keys or files.", 14, MUTED));
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private TextView text(String value, int size, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.setMargins(0, dp(4), 0, dp(8));
        view.setLayoutParams(layout);
        return view;
    }

    private void heading(LinearLayout group, String title) {
        TextView label = text(title, 21, FOREGROUND);
        label.setPadding(0, dp(16), 0, 0);
        if (Build.VERSION.SDK_INT >= 28) label.setAccessibilityHeading(true);
        group.addView(label);
    }

    private EditText input(LinearLayout group, String hint, String value) {
        EditText field = new EditText(this);
        field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        field.setSingleLine(true);
        field.setTextColor(FOREGROUND);
        field.setHintTextColor(MUTED);
        field.setHint(hint);
        field.setText(value);
        field.setContentDescription(hint.contains("cloud.") ? "Cloud HTTPS address" : "PC HTTPS address");
        field.setMinHeight(dp(48));
        group.addView(field, new LinearLayout.LayoutParams(-1, -2));
        return field;
    }

    private Button action(String label, boolean primary, Runnable task) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setText(label);
        button.setMinHeight(dp(48));
        button.setTextColor(primary ? BACKGROUND : FOREGROUND);
        button.setBackgroundTintList(ColorStateList.valueOf(primary ? ACCENT : Color.rgb(62, 66, 57)));
        button.setOnClickListener(view -> task.run());
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.setMargins(0, dp(4), 0, dp(4));
        button.setLayoutParams(layout);
        return button;
    }

    private void saveEndpoints() {
        try {
            String pcOrigin = pc.getText().toString().trim();
            String cloudOrigin = cloud.getText().toString().trim();
            pcOrigin = pcOrigin.isEmpty() ? "" : EndpointPolicy.importWorkspace(pcOrigin);
            cloudOrigin = cloudOrigin.isEmpty() ? "" : EndpointPolicy.normalize(cloudOrigin);
            endpoints.edit().putString("pc", pcOrigin).putString("cloud", cloudOrigin).apply();
            probeGeneration++;
            pc.setText(pcOrigin);
            cloud.setText(cloudOrigin);
            status.setText("Saved addresses only. Sign-in details remain in your browser.");
        } catch (IllegalArgumentException error) { status.setText(error.getMessage()); }
    }

    private void confirmForget() {
        new AlertDialog.Builder(this).setTitle("Forget saved addresses?")
                .setMessage("This clears the connection profiles on this phone. It does not delete files, sign out the browser or revoke a PC session.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Forget", (dialog, which) -> {
                    probeGeneration++;
                    endpoints.edit().clear().apply();
                    pc.setText("");
                    cloud.setText("");
                    status.setText("Connection profiles forgotten.");
                }).show();
    }

    private void importPcLink() {
        ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        ClipData clip = clipboard == null ? null : clipboard.getPrimaryClip();
        CharSequence value = clip == null || clip.getItemCount() != 1 ? null : clip.getItemAt(0).getText();
        try {
            String endpoint = EndpointPolicy.importWorkspace(value == null ? null : value.toString());
            probeGeneration++;
            pc.setText(endpoint);
            status.setText("PC address imported. Check the connection and save the address when ready. No sign-in details were imported.");
        } catch (IllegalArgumentException error) {
            status.setText("Copy the trusted HTTPS PC setup link first. Only an address or /connect link without credentials is accepted.");
        }
    }

    private void openPc(boolean diagnostics) {
        try {
            String value = EndpointPolicy.importWorkspace(pc.getText().toString());
            openUrl(diagnostics ? EndpointPolicy.connectionCheck(value) : EndpointPolicy.workspace(value));
        } catch (IllegalArgumentException error) { status.setText(error.getMessage()); }
    }

    private void openCloud() {
        try { openUrl(EndpointPolicy.cloudLibrary(cloud.getText().toString())); }
        catch (IllegalArgumentException error) { status.setText(error.getMessage()); }
    }

    private void openUrl(String address) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(address));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException error) {
            status.setText("No compatible browser is available on this device.");
        }
    }

    private void checkEndpoint(EditText field, boolean cloudEndpoint) {
        final String endpoint;
        final String entered = field.getText().toString();
        try {
            endpoint = cloudEndpoint ? EndpointPolicy.cloudReachability(entered)
                    : EndpointPolicy.reachability(EndpointPolicy.importWorkspace(entered));
        } catch (IllegalArgumentException error) {
            status.setText(error.getMessage());
            return;
        }
        pcCheck.setEnabled(false);
        cloudCheck.setEnabled(false);
        final long generation = ++probeGeneration;
        status.setText("Checking trusted HTTPS connection…");
        worker.execute(() -> {
            String message;
            try {
                message = probe(endpoint, cloudEndpoint);
            } catch (SSLException error) {
                message = "Certificate verification failed. Check the trusted certificate and hostname; do not ignore certificate warnings.";
            } catch (UnknownHostException error) {
                message = "Hostname not found. Check the address and authorized network DNS.";
            } catch (SocketTimeoutException error) {
                message = "Connection timed out. Check that the host and authorized network are online.";
            } catch (NoRouteToHostException error) {
                message = "No network route to this endpoint. Connect the authorized private network.";
            } catch (ConnectException error) {
                message = "Connection refused. Check that PocketPC is running at this port.";
            } catch (IllegalStateException error) {
                message = error.getMessage();
            } catch (Exception error) {
                message = "Cannot reach PocketPC at this address. Check the host, approved private network and endpoint.";
            }
            final String outcome = message;
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                pcCheck.setEnabled(true);
                cloudCheck.setEnabled(true);
                if (generation != probeGeneration) return;
                if (!entered.equals(field.getText().toString())) {
                    status.setText("The address changed during the check. Check the new address.");
                    return;
                }
                status.setText(outcome);
            });
        });
    }

    private static String probe(String address, boolean cloud) throws Exception {
        long started = android.os.SystemClock.elapsedRealtime();
        HttpsURLConnection connection = (HttpsURLConnection) new URL(address).openConnection();
        // Platform certificate and hostname verification are deliberately not overridden.
        connection.setConnectTimeout(8000);
        connection.setReadTimeout(8000);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setRequestProperty("Accept", "application/json");
        try {
            int code = connection.getResponseCode();
            if (code == 403) throw new IllegalStateException("Device or endpoint rejected. Check the approved peer list and hostname.");
            if (code == 404) throw new IllegalStateException("Connection check unavailable. Check the address and host version.");
            if (code >= 300 && code < 400) throw new IllegalStateException("Endpoint redirected instead of answering. Check the exact HTTPS address.");
            if (code != 200) throw new IllegalStateException("Endpoint rejected the check (HTTP " + code + ").");
            String type = connection.getContentType();
            if (type == null || !type.toLowerCase(java.util.Locale.ROOT).matches("application/json(?:;.*)?")
                    || connection.getContentLengthLong() > 8192)
                throw new IllegalStateException("Unexpected connection-check response.");
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            try (InputStream stream = connection.getInputStream()) {
                byte[] buffer = new byte[4096];
                int count;
                while ((count = stream.read(buffer)) != -1) {
                    if (android.os.SystemClock.elapsedRealtime() - started > 16000) throw new SocketTimeoutException();
                    if (output.size() + count > 8192) throw new IllegalStateException("Connection-check response is too large.");
                    output.write(buffer, 0, count);
                }
            }
            String content = new String(output.toByteArray(), StandardCharsets.UTF_8);
            long elapsed = android.os.SystemClock.elapsedRealtime() - started;
            JSONObject data = new JSONObject(content);
            if (!Boolean.TRUE.equals(data.opt("reachable")) || !Boolean.TRUE.equals(data.opt("encrypted"))
                    || !(data.opt("serverTime") instanceof Number))
                throw new IllegalStateException("Not a compatible PocketPC connection response.");
            if (cloud) {
                if (!"cloud".equals(data.opt("service")) || !(data.opt("version") instanceof Number)
                        || ((Number) data.opt("version")).doubleValue() != 1.0)
                    throw new IllegalStateException("Not a compatible PocketPC cloud endpoint.");
                return "Cloud endpoint responded over trusted HTTPS (" + elapsed + " ms). Sign in through your browser to access encrypted copies.";
            }
            String mode = data.optString("mode");
            if (!java.util.Arrays.asList("local", "lan", "private-remote").contains(mode)
                    || !(data.opt("authRequired") instanceof Boolean) || !(data.opt("passkeys") instanceof Boolean)
                    || (data.optBoolean("passkeys") && !data.optBoolean("authRequired"))
                    || ("private-remote".equals(mode) && !data.optBoolean("authRequired")))
                throw new IllegalStateException("Not a compatible PocketPC workspace endpoint.");
            return "PC reachable over trusted HTTPS (" + elapsed + " ms). "
                    + (data.optBoolean("passkeys") ? "Passkey sign-in available." : "Open the browser to sign in.");
        } finally { connection.disconnect(); }
    }

    @Override protected void onDestroy() {
        worker.shutdownNow();
        super.onDestroy();
    }
}
