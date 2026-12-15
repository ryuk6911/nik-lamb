/* ═════════════════════════════════════
   Nik-lamb — Popup Script
   Communicates with the content script.
   ═════════════════════════════════════ */

document.addEventListener('DOMContentLoaded', async () => {
  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const currentBid = document.getElementById('current-bid');
  const nextBid = document.getElementById('next-bid');
  const bidCount = document.getElementById('bid-count');
  const maxLimit = document.getElementById('max-limit');
  const btnArm = document.getElementById('btn-arm');
  const btnDisarm = document.getElementById('btn-disarm');
  const btnObserver = document.getElementById('btn-observer');
  const btnStopObserver = document.getElementById('btn-stop-observer');
  const btnLock = document.getElementById('btn-lock');
  const btnSetLimit = document.getElementById('btn-set-limit');
  const maxBidInput = document.getElementById('max-bid-input');
  const configStatus = document.getElementById('config-status');

  // Get the active tab
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isTargetPage = tab?.url?.includes('ireps.gov.in');

  if (!isTargetPage) {
    statusDot.className = 'status-dot no-page';
    statusText.textContent = 'Not on target page';
    btnArm.disabled = true;
    btnArm.style.opacity = '0.4';
    if (btnLock) {
      btnLock.disabled = true;
      btnLock.style.opacity = '0.4';
    }
    configStatus.textContent = '🌐 Navigate to the target page first.';
    return;
  }

  // Request status from content script
  function refreshStatus() {
    chrome.tabs.sendMessage(tab.id, { action: 'getStatus' }, (response) => {
      if (chrome.runtime.lastError || !response) {
        statusDot.className = 'status-dot no-page';
        statusText.textContent = 'Extension not loaded on page';
        configStatus.textContent = '🔄 Try refreshing the target page.';
        return;
      }

      currentLockState = response.lockState || 'idle';

      if (btnLock) {
        if (currentLockState === 'countdown') {
          btnLock.className = 'popup-btn btn-lock is-counting';
          btnLock.textContent = `⏳ CANCEL (${response.lockCountdownRemaining}s)`;
        } else if (currentLockState === 'locked') {
          btnLock.className = 'popup-btn btn-lock is-locked';
          btnLock.textContent = `🔓 UNLOCK (${response.lockDurationRemaining}s)`;
        } else {
          btnLock.className = 'popup-btn btn-lock';
          btnLock.textContent = '🔒 LOCK BID';
        }
      }

      if (currentLockState === 'countdown') {
        statusDot.className = 'status-dot locking';
        statusText.textContent = `LOCKING IN ${response.lockCountdownRemaining}s...`;
      } else if (currentLockState === 'locked') {
        statusDot.className = 'status-dot locked';
        statusText.textContent = `STATIC LOCK (${response.lockDurationRemaining}s)`;
      } else if (response.isArmed) {
        statusDot.className = 'status-dot armed';
        if (response.weAreLeading && response.leadingBidAmount) {
          statusText.textContent = `LEADING (₹${response.leadingBidAmount.toLocaleString('en-IN')}) 🏆`;
        } else {
          statusText.textContent = 'ARMED — WATCHING';
        }
      } else if (response.isObserver) {
        statusDot.className = 'status-dot observer';
        statusText.textContent = 'OBSERVER — SENDING';
      } else {
        statusDot.className = 'status-dot disarmed';
        statusText.textContent = 'DISARMED';
      }

      if (response.isArmed) {
        btnArm.style.display = 'none';
        btnDisarm.style.display = '';
      } else {
        btnArm.style.display = '';
        btnArm.disabled = !!response.isObserver;
        btnDisarm.style.display = 'none';
      }

      if (btnObserver && btnStopObserver) {
        if (response.isObserver) {
          btnObserver.style.display = 'none';
          btnStopObserver.style.display = '';
        } else {
          btnObserver.style.display = '';
          btnObserver.disabled = !!response.isArmed;
          btnStopObserver.style.display = 'none';
        }
      }

      if (response.weAreLeading && response.leadingBidAmount) {
        currentBid.textContent = `₹${response.leadingBidAmount.toLocaleString('en-IN')} (YOU 🏆)`;
      } else {
        currentBid.textContent = response.currentBid !== null
          ? `₹${response.currentBid.toLocaleString('en-IN')}`
          : '—';
      }
      nextBid.textContent = response.nextBid !== null
        ? `₹${response.nextBid.toLocaleString('en-IN')}`
        : '—';
      bidCount.textContent = response.bidCount || 0;
      maxLimit.textContent = response.maxBidLimit
        ? `₹${response.maxBidLimit.toLocaleString('en-IN')}`
        : '∞';

      if (response.configured) {
        configStatus.textContent = '✅ Selectors configured. Ready to bid.';
      } else {
        configStatus.textContent = '⚠️ Use the overlay on the page to set up selectors.';
      }
    });
  }

  refreshStatus();

  // Auto-refresh every 1 second while popup is open
  const refreshTimer = setInterval(refreshStatus, 1000);

  // Arm button
  btnArm.addEventListener('click', () => {
    chrome.tabs.sendMessage(tab.id, { action: 'arm' }, () => {
      refreshStatus();
    });
  });

  // Disarm button
  btnDisarm.addEventListener('click', () => {
    chrome.tabs.sendMessage(tab.id, { action: 'disarm' }, () => {
      refreshStatus();
    });
  });

  // Observer buttons (mutually exclusive with Armed)
  if (btnObserver) {
    btnObserver.addEventListener('click', () => {
      chrome.tabs.sendMessage(tab.id, { action: 'startObserver' }, () => {
        refreshStatus();
      });
    });
  }
  if (btnStopObserver) {
    btnStopObserver.addEventListener('click', () => {
      chrome.tabs.sendMessage(tab.id, { action: 'stopObserver' }, () => {
        refreshStatus();
      });
    });
  }

  let currentLockState = 'idle';

  // Lock button
  if (btnLock) {
    btnLock.addEventListener('click', () => {
      chrome.tabs.sendMessage(tab.id, { action: 'toggleLock' }, () => {
        refreshStatus();
      });
    });
  }

  // Set max limit
  btnSetLimit.addEventListener('click', () => {
    const val = parseFloat(maxBidInput.value);
    chrome.tabs.sendMessage(tab.id, {
      action: 'setMaxLimit',
      value: isNaN(val) || val <= 0 ? null : val
    }, () => {
      refreshStatus();
    });
  });
});
