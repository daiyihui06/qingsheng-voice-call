package bond.dainet.voice;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * 前台服务：通话期间显示常驻通知，防止系统在锁屏/后台时冻结 WebView 与 WebRTC 音频。
 * 由 JS 通过 Capacitor 桥接（CallForegroundPlugin）在通话开始时启动、挂断时停止。
 */
public class CallForegroundService extends Service {

    public static final String CHANNEL_ID = "voice_call_channel";
    public static final int NOTIFICATION_ID = 1001;
    public static final String ACTION_START = "bond.dainet.voice.START_CALL";
    public static final String ACTION_STOP = "bond.dainet.voice.STOP_CALL";

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        Notification notification = buildNotification(this);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private static Notification buildNotification(Context context) {
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(context, CHANNEL_ID);
        } else {
            builder = new Notification.Builder(context);
        }
        builder.setContentTitle("轻声")
                .setContentText("语音通话进行中")
                .setSmallIcon(android.R.drawable.ic_lock_lock)
                .setOngoing(true)
                .setOnlyAlertOnce(true);
        return builder.build();
    }

    private static void createChannel(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "语音通话", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("通话期间保持连接");
            channel.setShowBadge(false);
            nm.createNotificationChannel(channel);
        }
    }
}
