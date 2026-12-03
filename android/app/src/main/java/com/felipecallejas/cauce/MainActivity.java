package com.felipecallejas.cauce;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(WatchPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
