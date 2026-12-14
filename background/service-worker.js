/* ══════════════════════════════════════════
   Nik-lamb — Service Worker
   Handles notifications and background state.
   ══════════════════════════════════════════ */

// ── Cross-Device Observer Sync (ntfy.sh WebSocket + HTTP) ──
let syncWs = null;
let activeSyncRoom = null;
let syncReconnectTimer = null;

function getSyncTopic(room) {
  const clean = String(room || 'nl-sync-default').trim().replace(/[^a-zA-Z0-9_-]/g, '_') || 'nl-sync-default';
  return `niklamb_${clean}`;
}

function stopSyncListener() {
  activeSyncRoom = null;
  if (syncReconnectTimer) {
    clearTimeout(syncReconnectTimer);
    syncReconnectTimer = null;
  }
  if (syncWs) {
    try { syncWs.close(); } catch {}
    syncWs = null;
  }
}

function startSyncListener(room) {
  const topic = getSyncTopic(room);
  if (syncWs && activeSyncRoom === topic && syncWs.readyState === WebSocket.OPEN) {
    return;
  }
  stopSyncListener();
  activeSyncRoom = topic;

  try {
    syncWs = new WebSocket(`wss://ntfy.sh/${topic}/ws`);

    syncWs.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.event !== 'message' || !msg.message) return;
        const payload = JSON.parse(msg.message);
        chrome.tabs.query({
          url: [
            'https://ireps.gov.in/*',
            'https://*.ireps.gov.in/*',
            'http://ireps.gov.in/*',
            'http://*.ireps.gov.in/*'
          ]
        }, (tabs) => {
          for (const tab of tabs) {
            chrome.tabs.sendMessage(tab.id, { action: 'observerUpdate', data: payload }).catch(() => {});
          }
        });
      } catch {
        // Ignore non-JSON or malformed messages
      }
    });

    syncWs.addEventListener('close', () => {
      syncWs = null;
      if (activeSyncRoom === topic) {
        syncReconnectTimer = setTimeout(() => {
          if (activeSyncRoom === topic) startSyncListener(room);
        }, 1500);
      }
    });

    syncWs.addEventListener('error', () => {
      try { syncWs?.close(); } catch {}
    });
  } catch {
    // Retry on connection failure
    syncReconnectTimer = setTimeout(() => {
      if (activeSyncRoom === topic) startSyncListener(room);
    }, 2000);
  }
}

async function publishObserverUpdate(room, payload) {
  const topic = getSyncTopic(room);
  try {
    await fetch(`https://ntfy.sh/${topic}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch {
    // Ignore transient network errors
  }
}

// Listen for messages from content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message.action === 'notify') {
      await showNotification(message.title, message.body);
      sendResponse({ ok: true });
    } else if (message.action === 'observerPublish') {
      await publishObserverUpdate(message.room, message.payload);
      sendResponse({ ok: true });
    } else if (message.action === 'startSyncListener') {
      startSyncListener(message.room);
      sendResponse({ ok: true });
    } else if (message.action === 'stopSyncListener') {
      stopSyncListener();
      sendResponse({ ok: true });
    }
  })();
  return true;
});

// Show desktop notification
async function showNotification(title, body) {
  // Generate a simple icon as data URL using OffscreenCanvas
  const iconUrl = await getIconDataUrl();

  chrome.notifications.create(`nl-notify-${Date.now()}`, {
    type: 'basic',
    iconUrl,
    title: title || 'Nik-lamb',
    message: body || '',
    priority: 2
  });
}

// Generate icon as data URL (no file dependency)
async function getIconDataUrl() {
  const canvas = new OffscreenCanvas(128, 128);
  const ctx = canvas.getContext('2d');

  // Background
  ctx.fillStyle = '#0a1628';
  ctx.beginPath();
  ctx.roundRect(0, 0, 128, 128, 24);
  ctx.fill();

  // Lightning bolt
  ctx.fillStyle = '#00ff88';
  ctx.font = 'bold 72px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('⚡', 64, 68);

  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

// Keep service worker alive during active bidding or observing by using alarms
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'keepalive') {
    const { isArmed, isObserver } = await chrome.storage.local.get(['isArmed', 'isObserver']);
    if (!isArmed && !isObserver) {
      await chrome.alarms.clear('keepalive');
    }
  }
});

// When armed or observer state changes, manage the keepalive alarm
chrome.storage.onChanged.addListener(async (changes) => {
  if (changes.isArmed || changes.isObserver) {
    const { isArmed, isObserver } = await chrome.storage.local.get(['isArmed', 'isObserver']);
    if (isArmed || isObserver) {
      await chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
    } else {
      await chrome.alarms.clear('keepalive');
    }
  }
});
