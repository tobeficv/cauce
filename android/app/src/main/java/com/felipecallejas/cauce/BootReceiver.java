package com.felipecallejas.cauce;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/** Si el celular se reinicia (o la app se actualiza), retoma la vigilancia que estaba activa. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (!WatchService.prefs(ctx).getBoolean("active", false)) return;
        Intent i = new Intent(ctx, WatchService.class).setAction(WatchService.ACTION_CHECK);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
    }
}
