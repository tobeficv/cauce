package com.felipecallejas.cauce;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Vigilancia de una zona (ej. Longotoma) en primer plano.
 *
 * Por qué nativo: con el celular quieto y la pantalla apagada (de noche, en la carpa) Android entra
 * en Doze y posterga las tareas de fondo normales por horas. Un servicio en primer plano + alarmas
 * exactas "allow while idle" despierta el teléfono cada 15 min aunque esté en Doze.
 */
public class WatchService extends Service {
    public static final String ACTION_START = "cauce.watch.START";
    public static final String ACTION_CHECK = "cauce.watch.CHECK";
    public static final String ACTION_STOP = "cauce.watch.STOP";
    public static final String ACTION_TEST = "cauce.watch.TEST";
    public static final String PREFS = "cauce_watch";
    static final String API = "https://cauce-dga.vercel.app/api/zona?z=";
    static final long INTERVAL = 15 * 60 * 1000L;
    static final long STALE_WARN = 60 * 60 * 1000L;
    static final String CH_STATUS = "cauce_vigilancia";
    static final String CH_ALERT = "cauce_alertas_crecida";
    static final int ID_STATUS = 4100, ID_ALERT = 4101, ID_WARN = 4102;
    static final String[] LABEL = {"Sin riesgo", "Precaución", "Alerta", "Peligro"};

    // Varios hilos: si una consulta queda colgada (DNS sin respuesta con mala señal), las siguientes
    // revisiones y el aviso de "sin datos" no deben quedar en cola detrás de ella.
    private final ExecutorService exec = Executors.newCachedThreadPool();
    private final AtomicLong running = new AtomicLong(0); // inicio de la revisión en curso (0 = ninguna)
    static final long DEADLINE = 270 * 1000L;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_CHECK;
        SharedPreferences p = prefs(this);
        if (ACTION_STOP.equals(action)) {
            p.edit().putBoolean("active", false).apply();
            cancelAlarm();
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_START.equals(action) && intent.getStringExtra("zona") != null) {
            // Lugar nuevo: el nivel y los avisos del lugar anterior no aplican
            if (!intent.getStringExtra("zona").equals(p.getString("zona", null))) {
                p.edit().remove("level").remove("lastAlert").remove("lastOk").remove("warned").remove("statusText").apply();
            }
            p.edit().putBoolean("active", true).putString("zona", intent.getStringExtra("zona"))
                .putString("nombre", intent.getStringExtra("nombre")).apply();
        }
        if (ACTION_TEST.equals(action)) {
            // Simulacro: misma cadena (servidor → servicio → alarma), sin tocar el estado real
            exec.execute(this::simulacro);
            if (!p.getBoolean("active", false)) return START_NOT_STICKY;
        }
        if (!p.getBoolean("active", false)) { stopSelf(); return START_NOT_STICKY; }

        createChannels(this);
        Notification n = statusNotification(p.getString("statusText", "Iniciando vigilancia…"));
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(ID_STATUS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(ID_STATUS, n);
        }
        scheduleNext();
        exec.execute(this::check);
        return START_STICKY; // si el sistema mata el servicio, lo vuelve a crear
    }

    // ---------- revisión ----------
    private void check() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cauce:check");
        wl.acquire(4 * 60 * 1000L);
        SharedPreferences p = prefs(this);
        long now = System.currentTimeMillis();
        long prev = running.get();
        if (prev != 0 && now - prev < DEADLINE + 30000) { if (wl.isHeld()) wl.release(); return; } // ya hay una en curso
        running.set(now);
        String zona = p.getString("zona", "longotoma");
        try {
            JSONObject z = fetchConPlazo(API + zona);
            if (z.has("error")) throw new Exception(z.getString("error"));
            long calculado = z.optLong("calculado", now);
            // Si el servidor entrega datos viejos (no se pudo refrescar), cuenta como falla
            if (now - calculado > STALE_WARN) throw new Exception("datos del servidor con más de 1 h");
            onResult(p, z, now);
        } catch (Exception e) {
            onFailure(p, now, e.getMessage());
        } finally {
            p.edit().putLong("lastCheck", now).apply();
            running.compareAndSet(now, 0);
            if (wl.isHeld()) wl.release();
        }
    }

    // Los timeouts de HttpURLConnection no cubren la búsqueda DNS: plazo total con un Future
    private JSONObject fetchConPlazo(String url) throws Exception {
        Future<JSONObject> f = exec.submit(() -> fetch(url));
        try {
            return f.get(DEADLINE, TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            f.cancel(true);
            throw new Exception("la red no respondió en " + (DEADLINE / 60000) + " min");
        } catch (java.util.concurrent.ExecutionException e) {
            Throwable c = e.getCause();
            throw c instanceof Exception ? (Exception) c : new Exception(String.valueOf(c));
        }
    }

    private void simulacro() {
        String zona = prefs(this).getString("zona", "longotoma");
        try {
            JSONObject z = fetchConPlazo(API + zona + "&simular=2");
            JSONArray rz = z.getJSONArray("razones");
            alert("SIMULACRO · " + LABEL[z.getInt("nivel")].toUpperCase() + " de crecida", "• " + rz.getJSONObject(0).getString("texto")
                + "\nAsí sonará una alerta real. Cauce revisa la zona cada 15 minutos.", z.getInt("nivel"));
        } catch (Exception e) {
            alert("SIMULACRO falló", "No se pudo consultar el servidor: " + e.getMessage() + ". Revisa tu conexión.", 1);
        }
    }

    private void onResult(SharedPreferences p, JSONObject z, long now) throws Exception {
        int level = z.getInt("nivel");
        int last = p.getInt("level", 0);
        long lastAlert = p.getLong("lastAlert", 0);
        JSONArray razones = z.getJSONArray("razones");
        StringBuilder why = new StringBuilder();
        for (int i = 0; i < razones.length(); i++) {
            JSONObject r = razones.getJSONObject(i);
            if (level == 0 || r.getInt("nivel") > 0) {
                if (why.length() > 0) why.append("\n");
                why.append("• ").append(r.getString("texto"));
            }
        }
        // Línea de estado: nivel + río principal + hora
        String rio = "";
        JSONArray rios = z.optJSONArray("rios");
        if (rios != null && rios.length() > 0 && rios.getJSONObject(0).has("valor")) {
            rio = " · Petorca " + String.format(Locale.US, "%.1f", rios.getJSONObject(0).getDouble("valor")) + " m³/s";
        }
        String hhmm = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(now));
        JSONArray avisos = z.optJSONArray("avisos");
        String parcial = avisos != null && avisos.length() > 0 ? " · datos parciales" : "";
        String status = LABEL[level] + rio + " · revisado " + hhmm + parcial;
        updateStatus(status);
        p.edit().putString("statusText", status).putLong("lastOk", now).putBoolean("warned", false)
            .putInt("lastResultLevel", level).putString("lastWhy", why.toString()).apply();
        cancel(ID_WARN);

        String title = null;
        if (level > last) {
            title = level >= 2 ? "⚠️ " + LABEL[level].toUpperCase() + " de crecida — " + p.getString("nombre", "tu zona")
                : "Precaución: " + p.getString("nombre", "tu zona");
        } else if (level >= 2 && now - lastAlert >= 60 * 60 * 1000L) {
            title = "⚠️ Sigue " + LABEL[level].toUpperCase() + " de crecida — " + p.getString("nombre", "tu zona");
        } else if (level == 0 && last >= 1) {
            title = "✅ Bajó el riesgo de crecida — " + p.getString("nombre", "tu zona");
        }
        if (title != null) {
            alert(title, why.toString(), level);
            p.edit().putLong("lastAlert", now).apply();
        }
        p.edit().putInt("level", level).apply();
    }

    private void onFailure(SharedPreferences p, long now, String msg) {
        long lastOk = p.getLong("lastOk", now);
        if (p.getLong("lastOk", 0) == 0) p.edit().putLong("lastOk", now).apply();
        String hhmm = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(now));
        updateStatus("Sin conexión con la DGA · reintento " + hhmm);
        if (now - lastOk > STALE_WARN && !p.getBoolean("warned", false)) {
            // Un silencio NO significa "todo bien": avisar que no hay datos
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, CH_ALERT)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Cauce: sin datos hace más de 1 hora")
                .setStyle(new NotificationCompat.BigTextStyle().bigText(
                    "No se pudo consultar las estaciones de la DGA (" + msg + "). Revisa el estado de los ríos por otro medio: SENAPRED, radio local, Carabineros."))
                .setContentIntent(openApp())
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true);
            nm().notify(ID_WARN, b.build());
            p.edit().putBoolean("warned", true).apply();
        }
    }

    private JSONObject fetch(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(20000);
        c.setReadTimeout(240000); // la primera consulta del servidor a la DGA puede tardar ~2–3 min
        c.setRequestProperty("Accept", "application/json");
        try {
            int code = c.getResponseCode();
            BufferedReader r = new BufferedReader(new InputStreamReader(code < 400 ? c.getInputStream() : c.getErrorStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            if (code >= 400) throw new Exception("HTTP " + code);
            return new JSONObject(sb.toString());
        } finally {
            c.disconnect();
        }
    }

    // ---------- notificaciones ----------
    static void createChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationChannel status = new NotificationChannel(CH_STATUS, "Vigilancia activa", NotificationManager.IMPORTANCE_LOW);
        status.setDescription("Estado de la zona vigilada (notificación fija)");
        nm.createNotificationChannel(status);
        NotificationChannel alert = new NotificationChannel(CH_ALERT, "Alertas de crecida", NotificationManager.IMPORTANCE_HIGH);
        alert.setDescription("Suena como alarma cuando sube el riesgo de crecida");
        alert.enableVibration(true);
        alert.setVibrationPattern(new long[]{0, 800, 400, 800, 400, 800});
        alert.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM),
            new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        alert.setBypassDnd(true);
        alert.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(alert);
    }

    private Notification statusNotification(String text) {
        return new NotificationCompat.Builder(this, CH_STATUS)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Cauce vigila " + prefs(this).getString("nombre", "tu zona"))
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openApp())
            .build();
    }

    private void updateStatus(String text) { nm().notify(ID_STATUS, statusNotification(text)); }

    private void alert(String title, String body, int level) {
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CH_ALERT)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body.replace("\n", " "))
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(level >= 2 ? NotificationCompat.CATEGORY_ALARM : NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openApp())
            .setAutoCancel(true);
        if (level == 0) b.setSilent(true);
        nm().notify(ID_ALERT, b.build());
    }

    private PendingIntent openApp() {
        Intent i = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private NotificationManager nm() { return (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE); }
    private void cancel(int id) { nm().cancel(id); }

    // ---------- alarma cada 15 min (funciona en Doze) ----------
    private PendingIntent alarmIntent() {
        Intent i = new Intent(this, WatchService.class).setAction(ACTION_CHECK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return Build.VERSION.SDK_INT >= 26 ? PendingIntent.getForegroundService(this, 1, i, flags) : PendingIntent.getService(this, 1, i, flags);
    }

    private void scheduleNext() {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        long at = SystemClock.elapsedRealtime() + INTERVAL;
        boolean exact = Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms();
        if (exact && Build.VERSION.SDK_INT >= 23) am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, alarmIntent());
        else if (Build.VERSION.SDK_INT >= 23) am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, alarmIntent());
        else am.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, alarmIntent());
    }

    private void cancelAlarm() {
        ((AlarmManager) getSystemService(Context.ALARM_SERVICE)).cancel(alarmIntent());
    }

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    @Override
    public void onDestroy() {
        exec.shutdown();
        super.onDestroy();
    }
}
