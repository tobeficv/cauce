package com.felipecallejas.cauce;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Puente JS ↔ servicio de vigilancia nativo. */
@CapacitorPlugin(name = "CauceWatch")
public class WatchPlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        Context ctx = getContext();
        Intent i = new Intent(ctx, WatchService.class).setAction(WatchService.ACTION_START)
            .putExtra("zona", call.getString("zona", "longotoma"))
            .putExtra("nombre", call.getString("nombre", "Longotoma"));
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
        call.resolve(status(ctx));
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Context ctx = getContext();
        ctx.startService(new Intent(ctx, WatchService.class).setAction(WatchService.ACTION_STOP));
        WatchService.prefs(ctx).edit().putBoolean("active", false).apply();
        call.resolve(status(ctx));
    }

    @PluginMethod
    public void status(PluginCall call) { call.resolve(status(getContext())); }

    @PluginMethod
    public void test(PluginCall call) {
        Context ctx = getContext();
        Intent i = new Intent(ctx, WatchService.class).setAction(WatchService.ACTION_TEST);
        if (Build.VERSION.SDK_INT >= 26 && WatchService.prefs(ctx).getBoolean("active", false)) ctx.startForegroundService(i); else ctx.startService(i);
        call.resolve(status(ctx));
    }

    /** Pide excluir la app de la optimización de batería (sin esto algunos celulares matan la vigilancia). */
    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= 23 && !isIgnoringBattery(ctx)) {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).setData(Uri.parse("package:" + ctx.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        }
        call.resolve(status(ctx));
    }

    static boolean isIgnoringBattery(Context ctx) {
        if (Build.VERSION.SDK_INT < 23) return true;
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        return pm.isIgnoringBatteryOptimizations(ctx.getPackageName());
    }

    static JSObject status(Context ctx) {
        SharedPreferences p = WatchService.prefs(ctx);
        JSObject o = new JSObject();
        o.put("active", p.getBoolean("active", false));
        o.put("zona", p.getString("zona", null));
        o.put("lastCheck", p.getLong("lastCheck", 0));
        o.put("lastOk", p.getLong("lastOk", 0));
        o.put("level", p.getInt("level", 0));
        o.put("statusText", p.getString("statusText", ""));
        o.put("batteryExempt", isIgnoringBattery(ctx));
        return o;
    }
}
