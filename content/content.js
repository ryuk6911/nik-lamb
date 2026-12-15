/* ============================================================
   Nik-lamb — Content Script
   Content script for Nik-lamb.
   ============================================================ */

(function () {
  'use strict';

  // Prevent double injection
  if (window.__NL_LOADED__) return;
  window.__NL_LOADED__ = true;

  // ── State ──
  let isArmed = false;
  let isObserver = false;
  let syncRoom = 'nl-sync-default';
  let lastObservedNextBid = null;
  let lastObservedCurrentBid = null;
  let lastObserverUpdateAt = 0;
  const instanceId = Math.random().toString(36).slice(2, 10);
  let maxBidLimit = Infinity;
  let maxJumpLimit = Infinity;  // Max allowed jump between consecutive bids
  let lastKnownNextBid = null;  // Track the NEXT bid input value (our trigger)
  let lastSubmittedBid = null;  // Track the last rounded bid amount we submitted
  let lastBidPlacedAt = 0;      // Timestamp of last placed bid (scopes auto-confirmation)
  let awaitingConfirmClick = false; // Single-shot flag for auto-confirming modal dialog
  let isSubmittingBid = false;  // Re-entrancy guard during fillBidAmount + clickBidButton
  let weAreLeading = false;     // True when our own bid is currently the highest
  let ourActiveBid = null;      // The bid amount we are currently leading with
  let awaitingReflectionOf = null; // The bid amount waiting for nextBid to advance
  let ourLeadRate = null;       // The nextBid rate that was set after our bid was accepted
  let confirmPollTimer = null;  // High-frequency confirmation dialog poll interval
  let bidCount = 0;
  let observer = null;
  let parentObserver = null;
  let observedInputEl = null;
  let confirmObserver = null;
  let pollInterval = null;
  let selectorConfig = null;
  let isSelectingMode = false;
  let selectingField = null;
  let highlightedEl = null;
  let logs = [];
  let lastNetworkBidTimestamp = 0;
  let lastActTimestamp = 0;  // Prevent double-acting within a short window

  // ── Static Lock State (5s delay -> 45s freeze) ──
  let lockState = 'idle'; // 'idle' | 'countdown' | 'locked'
  let isLocked = false;
  let lockDelay = 5;          // seconds before lock engages (default: 5)
  let lockDuration = 45;      // seconds lock remains active (default: 45)
  let lockCountdownRemaining = 0;
  let lockDurationRemaining = 0;
  let lockCountdownTimer = null;
  let lockDurationTimer = null;
  let lockShield = null;
  const blockedEvents = [
    'click', 'dblclick', 'mousedown', 'mouseup',
    'pointerdown', 'pointerup', 'touchstart', 'touchend',
    'submit', 'keydown'
  ];

  // ── Default selector hints (user will configure these) ──
  const DEFAULT_SELECTORS = {
    currentBidDisplay: '', // Element showing the current highest bid (display only)
    nextBidInput: '',      // Input showing next valid bid amount (OUR TRIGGER)
    bidAmountInput: '',    // Input where the actual bid amount must be entered
    bidButton: '',         // The submit/place bid button
  };

  // ── Logging ──
  function log(msg, type = 'info') {
    const entry = {
      time: new Date().toLocaleTimeString('en-IN', { hour12: false, fractionalSecondDigits: 3 }),
      msg,
      type
    };
    logs.push(entry);
    if (logs.length > 200) logs.shift();
    updateOverlayLog(entry);
    console.log(`[NL][${entry.time}] ${msg}`);
  }

  // ── Core: Extract numeric value from text ──
  function extractNumber(text) {
    if (!text) return null;
    // Remove currency symbols, commas, spaces
    const cleaned = text.toString().replace(/[₹$,\s]/g, '').trim();
    const num = parseFloat(cleaned);
    return isNaN(num) ? null : num;
  }

  // ── Core: Get element by selector safely ──
  function getEl(selector) {
    if (!selector) return null;
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  }

  // ── Core: Read next bid amount (the value IREPS pre-fills — THIS IS OUR TRIGGER) ──
  function readNextBidAmount() {
    if (!selectorConfig?.nextBidInput) return null;
    const el = getEl(selectorConfig.nextBidInput);
    if (!el) {
      return null;
    }
    // This is typically an input field — read .value
    const text = el.value || el.textContent || '';
    return extractNumber(text);
  }

  // ── Core: Read current bid from page (for DISPLAY only, not detection) ──
  function readCurrentBidForDisplay() {
    if (!selectorConfig?.currentBidDisplay) return null;
    const el = getEl(selectorConfig.currentBidDisplay);
    if (!el) return null;
    const text = el.value || el.textContent || '';
    return extractNumber(text);
  }

  // ── Helper: Compute next valid whole-number bid ──
  // Always rounds UP to the next whole number (ceiling) so the bid is >= minimum required rate.
  // If nextBid <= currentBid, advances to the next whole number above currentBid.
  function getNextWholeBid(nextBid, currentBid = null) {
    if (nextBid === null || isNaN(nextBid)) return null;
    let target = Math.ceil(nextBid);
    if (currentBid !== null && !isNaN(currentBid) && target <= currentBid) {
      target = Math.floor(currentBid) + 1;
    }
    return target;
  }

  // ── Core: Fill the bid amount input field (next whole number) ──
  function fillBidAmount(value) {
    if (isLocked) {
      return false;
    }
    if (!selectorConfig?.bidAmountInput) {
      log('⚠️ No bid amount input configured — skipping fill', 'warn');
      return false;
    }
    const el = getEl(selectorConfig.bidAmountInput);
    if (!el) {
      log(`❌ Bid amount input not found: ${selectorConfig.bidAmountInput}`, 'error');
      return false;
    }

    const wholeValue = getNextWholeBid(Number(value), readCurrentBidForDisplay()) ?? Math.ceil(Number(value));

    // Set the value
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, 'value'
    )?.set;
    if (nativeInputValueSetter) {
      nativeInputValueSetter.call(el, wholeValue);
    } else {
      el.value = wholeValue;
    }

    // Dispatch events so the page's validation recognizes the new value
    // (Omit blur as blur can trigger async field-validation delays)
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

    log(`📝 Filled bid amount: ₹${wholeValue} → ${selectorConfig.bidAmountInput}`, 'info');
    return true;
  }

  // ── Core: Click the submit button ──
  function clickBidButton() {
    if (isLocked) {
      return false;
    }
    if (!selectorConfig?.bidButton) return false;
    const btn = getEl(selectorConfig.bidButton);
    if (!btn) {
      log('❌ Submit button not found!', 'error');
      return false;
    }
    if (btn.disabled) {
      log('⚠️ Submit button was disabled — auto-enabling to place bid', 'warn');
      btn.disabled = false;
      btn.removeAttribute('disabled');
    }
    btn.click();
    return true;
  }

  // ── Core: The detection logic ──
  // Watches #calculatedMinBidRate — when it changes, someone just bid.
  // Advances to the next whole number (ceiling) and submits once.
  function checkAndBid(source = 'poll', overrideNextBid = null, overrideCurrentBid = null) {
    if (!isArmed || isLocked || isSubmittingBid) return;

    // Check for any pending confirmation dialog first
    if (awaitingConfirmClick) {
      scanAndClickConfirmDialog();
    }

    const now = Date.now();

    // Reset reflection wait after 6s safety timeout
    if (awaitingReflectionOf !== null && (now - lastBidPlacedAt > 6000)) {
      awaitingReflectionOf = null;
    }

    const nextBid = overrideNextBid !== null ? overrideNextBid : readNextBidAmount();
    const currentBid = overrideCurrentBid !== null ? overrideCurrentBid : readCurrentBidForDisplay();
    if (nextBid === null) return;

    // Never act on a lower/stale nextBid (ascending auction: only increases can be new bids)
    if (lastKnownNextBid !== null && nextBid < lastKnownNextBid) {
      return;
    }

    const targetBid = getNextWholeBid(nextBid, currentBid);

    // Direct confirmation from currentBidDisplay (if configured by user)
    if (currentBid !== null && ourActiveBid !== null && Math.ceil(currentBid) === ourActiveBid) {
      if (!weAreLeading) {
        weAreLeading = true;
        updateOverlayStatus();
      }
      lastKnownNextBid = nextBid;
      updateOverlayCurrentBid(currentBid, targetBid);
      return;
    }

    // Detect if the next bid value increased
    if (lastKnownNextBid !== null && nextBid > lastKnownNextBid) {
      // 1. Check if this update is the reflection of our own accepted bid:
      // When we submit bid B, IREPS updates nextBid to B + increment (any increment size).
      if (awaitingReflectionOf !== null) {
        if (nextBid >= awaitingReflectionOf) {
          awaitingReflectionOf = null;
          ourActiveBid = lastSubmittedBid;
          ourLeadRate = nextBid;
          weAreLeading = true;
          lastKnownNextBid = nextBid;
          log(`🎯 Own bid (₹${ourActiveBid}) accepted! We are in the lead (next rate: ₹${nextBid}). Waiting for competitor...`, 'success');
          updateOverlayStatus();
          updateOverlayCurrentBid(currentBid ?? ourActiveBid, targetBid);
          return;
        }
      }

      // 2. If we were leading:
      if (weAreLeading) {
        // Ignore 2-phase DWR jitter or equal lead rate
        if (ourLeadRate !== null && nextBid <= ourLeadRate) {
          lastKnownNextBid = nextBid;
          updateOverlayCurrentBid(currentBid ?? ourActiveBid, targetBid);
          return;
        }
        // nextBid increased strictly beyond ourLeadRate: a competitor has placed a bid!
        weAreLeading = false;
        ourLeadRate = null;
        updateOverlayStatus();
        log(`🔔 COMPETITOR OUTBID US! Next bid: ₹${lastKnownNextBid} → ₹${nextBid} (Target: ₹${targetBid}) [via ${source}]`, 'alert');
      } else {
        log(`🔔 CHANGE DETECTED! Next bid: ₹${lastKnownNextBid} → ₹${nextBid} (Target: ₹${targetBid}) [via ${source}]`, 'alert');
      }

      // 3. Self-outbidding prevention: Never submit a bid that is <= what we already submitted
      if (lastSubmittedBid !== null && targetBid <= lastSubmittedBid) {
        lastKnownNextBid = nextBid;
        updateOverlayCurrentBid(currentBid ?? lastSubmittedBid, targetBid);
        return;
      }

      // 4. Post-submit stabilization guard (250ms): prevents DWR multi-phase / input-event double-bids
      if (now - lastBidPlacedAt < 250) {
        lastKnownNextBid = nextBid;
        updateOverlayCurrentBid(currentBid ?? lastSubmittedBid, targetBid);
        return;
      }

      // 4. Check if target bid exceeds our max limit
      if (targetBid > maxBidLimit) {
        log(`🛑 Next bid ₹${targetBid} exceeds max limit ₹${maxBidLimit}. STOPPING.`, 'warn');
        lastKnownNextBid = nextBid;
        setArmed(false);
        updateOverlayStatus();
        return;
      }

      // 5. Check for suspicious spike (bait protection)
      const jump = nextBid - lastKnownNextBid;
      if (maxJumpLimit !== Infinity && jump > maxJumpLimit) {
        log(`🚨 SPIKE BLOCKED! Jump ₹${lastKnownNextBid} → ₹${nextBid} (Δ₹${jump.toFixed(2)}) exceeds max jump ₹${maxJumpLimit}. PAUSED.`, 'warn');
        lastKnownNextBid = nextBid;
        setArmed(false);
        updateOverlayStatus();
        return;
      }

      // Lock out re-entrant calls from input/change events fired during fillBidAmount
      isSubmittingBid = true;
      lastKnownNextBid = nextBid;

      try {
        log(`⚡ ACTING! Submitting ₹${targetBid}`, 'bid');

        // Step 1: Fill the next whole-number bid amount into the input field
        const filled = fillBidAmount(targetBid);

        // Sync lastKnownNextBid in case nextBidInput and bidAmountInput are the same element
        const currentInputVal = readNextBidAmount();
        if (currentInputVal !== null) {
          lastKnownNextBid = currentInputVal;
        }

        // Step 2: Click submit once
        const clicked = clickBidButton();
        if (clicked) {
          bidCount++;
          lastSubmittedBid = targetBid;
          lastBidPlacedAt = now;
          awaitingConfirmClick = true;
          awaitingReflectionOf = targetBid;
          weAreLeading = false;
          ourLeadRate = null;
          log(`✅ Entry #${bidCount} placed! (₹${targetBid})${filled ? '' : ' ⚠️ amount field not filled'}`, 'success');

          // Step 3: Instant scan for confirmation dialog (0ms) + fast 15ms poll
          scanAndClickConfirmDialog();
          startFastConfirmCheck();
        } else {
          log(`❌ Click failed! Selector: ${selectorConfig?.bidButton}`, 'error');
          awaitingReflectionOf = null;
        }
      } finally {
        isSubmittingBid = false;
      }
    }

    lastKnownNextBid = overrideNextBid !== null ? nextBid : (readNextBidAmount() ?? nextBid);
    updateOverlayCurrentBid(currentBid ?? (weAreLeading ? ourActiveBid : null), targetBid);
  }

  // ── Observer Mode: Read-only monitoring, sends bid updates to Armed device ──
  function checkAndObserve(source = 'poll') {
    if (!isObserver || isArmed) return;

    const nextBid = readNextBidAmount();
    const currentBid = readCurrentBidForDisplay();
    if (nextBid === null) return;

    const targetBid = getNextWholeBid(nextBid, currentBid);

    if (nextBid !== lastObservedNextBid || (currentBid !== null && currentBid !== lastObservedCurrentBid)) {
      lastObservedNextBid = nextBid;
      lastObservedCurrentBid = currentBid;

      chrome.runtime.sendMessage({
        action: 'observerPublish',
        room: syncRoom,
        payload: {
          nextBid,
          currentBid,
          targetBid,
          ts: Date.now(),
          senderId: instanceId
        }
      });

      log(`📡 [OBSERVER] Sent update: Next ₹${nextBid} (Target ₹${targetBid}) [via ${source}]`, 'info');
    }

    updateOverlayCurrentBid(currentBid, targetBid);
  }

  function handleLiveTick(source) {
    if (isArmed) {
      checkAndBid(source);
    } else if (isObserver) {
      checkAndObserve(source);
    }
  }

  // ── Network Intercept: Listen for bid data from MAIN world interceptor ──
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.data?.type !== 'nl-intercept') return;
    if ((!isArmed && !isObserver) || isLocked) return;

    const payload = event.data.payload;
    const now = Date.now();

    // Debounce: skip if we just processed a network event <15ms ago
    if (now - lastNetworkBidTimestamp < 15) return;
    lastNetworkBidTimestamp = now;

    // Only log when there's actually new data (reduces noise)
    if (payload.isNewData) {
      const tag = payload.priority === 'high' ? '🔴' : '📡';
      log(`${tag} Network [${payload.source}]: ${payload.url?.substring(payload.url.lastIndexOf('/') + 1, payload.url.lastIndexOf('/') + 50)}`, 'info');

      // If DWR parsing found bid values, log them for debugging
      if (payload.dwrValues && payload.dwrValues.length > 0) {
        log(`   └─ DWR values detected: [${payload.dwrValues.join(', ')}]`, 'info');
      }
    }

    // High priority (known DWR endpoints) → check immediately, no rAF delay
    if (payload.priority === 'high') {
      handleLiveTick('network');
    } else {
      // Low priority → use rAF to check on next render frame
      requestAnimationFrame(() => {
        handleLiveTick('network');
      });
    }
  });

  function isVisible(el) {
    if (!el) return false;
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0' && el.offsetParent !== null;
  }

  function onTargetInputEvent() {
    handleLiveTick('input-event');
  }

  function onTargetChangeEvent() {
    handleLiveTick('change-event');
  }

  // ── MutationObserver: Watch the NEXT BID INPUT for changes ──
  function startObserver() {
    stopObserver();

    // Target the next bid input element — this is what changes when someone bids
    let target = null;
    if (selectorConfig?.nextBidInput) {
      target = getEl(selectorConfig.nextBidInput);
    }

    observer = new MutationObserver(() => {
      handleLiveTick('mutation');
    });

    if (target) {
      // Watch the input element for attribute changes (value, etc.)
      observer.observe(target, {
        attributes: true,
        attributeFilter: ['value'],
        childList: true,
        characterData: true,
        subtree: true
      });

      // Also watch the PARENT for child replacement (DWR might replace the element)
      if (target.parentElement) {
        parentObserver = new MutationObserver(() => {
          handleLiveTick('parent-mutation');
        });
        parentObserver.observe(target.parentElement, {
          childList: true,
          subtree: true,
          characterData: true
        });
      }

      // Direct event listeners on the input (catches programmatic changes)
      observedInputEl = target;
      observedInputEl.addEventListener('input', onTargetInputEvent);
      observedInputEl.addEventListener('change', onTargetChangeEvent);

      log(`👁️ Observer watching: ${selectorConfig.nextBidInput} (next bid input)`, 'info');
    } else {
      // Fallback: observe entire body
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['value']
      });
      log('👁️ Observer watching: full body (next bid input not found)', 'info');
    }
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (parentObserver) {
      parentObserver.disconnect();
      parentObserver = null;
    }
    if (observedInputEl) {
      observedInputEl.removeEventListener('input', onTargetInputEvent);
      observedInputEl.removeEventListener('change', onTargetChangeEvent);
      observedInputEl = null;
    }
  }

  // ── Confirmation Dialog Handling: Instant scan + Fast Polling + MutationObserver ──
  function scanAndClickConfirmDialog() {
    if (!isArmed || isLocked || !awaitingConfirmClick) return false;
    if (Date.now() - lastBidPlacedAt > 4000) {
      awaitingConfirmClick = false;
      if (confirmPollTimer) {
        clearInterval(confirmPollTimer);
        confirmPollTimer = null;
      }
      return false;
    }

    const configuredBidBtn = selectorConfig?.bidButton ? getEl(selectorConfig.bidButton) : null;

    // Scan all potential confirm buttons on the page
    const candidates = document.querySelectorAll(
      'button, input[type="button"], input[type="submit"], .modal .btn, .swal2-confirm, .bootbox-accept'
    );

    for (const btn of candidates) {
      if (!isVisible(btn)) continue;
      if (overlay && overlay.contains(btn)) continue;
      if (configuredBidBtn && (btn === configuredBidBtn || configuredBidBtn.contains(btn))) continue;

      const text = (btn.value || btn.textContent || '').trim().toLowerCase();
      const isConfirmText = (text === 'ok' || text === 'yes' || text === 'confirm' || text === 'proceed' || text === 'accept');
      const isPrimaryModalBtn = btn.matches('.modal .btn-primary, .modal .btn-success, .swal2-confirm, .bootbox-accept');

      if (isConfirmText || isPrimaryModalBtn) {
        awaitingConfirmClick = false;
        if (confirmPollTimer) {
          clearInterval(confirmPollTimer);
          confirmPollTimer = null;
        }
        lastActTimestamp = Date.now();
        log(`🔘 Instant auto-confirmed dialog: "${text}"`, 'info');
        btn.click();
        return true;
      }
    }
    return false;
  }

  function startFastConfirmCheck() {
    if (confirmPollTimer) clearInterval(confirmPollTimer);
    const startTime = Date.now();
    confirmPollTimer = setInterval(() => {
      if (!awaitingConfirmClick || Date.now() - startTime > 4000) {
        clearInterval(confirmPollTimer);
        confirmPollTimer = null;
        return;
      }
      scanAndClickConfirmDialog();
    }, 15);
  }

  function startConfirmObserver() {
    stopConfirmObserver();

    confirmObserver = new MutationObserver(() => {
      if (awaitingConfirmClick) {
        scanAndClickConfirmDialog();
      }
    });

    confirmObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden']
    });
  }

  function stopConfirmObserver() {
    if (confirmObserver) {
      confirmObserver.disconnect();
      confirmObserver = null;
    }
    if (confirmPollTimer) {
      clearInterval(confirmPollTimer);
      confirmPollTimer = null;
    }
  }

  // ── Check a newly-added DOM node for confirmation buttons ──
  function handleConfirmationInNode(node) {
    if (!awaitingConfirmClick) return;
    scanAndClickConfirmDialog();
  }

  // ── Polling fallback (for AJAX-updated content MutationObserver might miss) ──
  function startPolling(intervalMs = 30) {
    stopPolling();
    pollInterval = setInterval(() => {
      handleLiveTick('poll');
    }, intervalMs);
    log(`🔄 Polling started (${intervalMs}ms interval)`, 'info');
  }

  function stopPolling() {
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  }

  // ── Armed state management ──
  function setArmed(armed) {
    if (armed && isObserver) {
      setObserver(false);
    }
    isArmed = armed;
    if (armed) {
      lastKnownNextBid = readNextBidAmount();
      lastSubmittedBid = null;
      ourActiveBid = null;
      ourLeadRate = null;
      awaitingReflectionOf = null;
      weAreLeading = false;
      awaitingConfirmClick = false;
      const displayBid = readCurrentBidForDisplay();
      const roundedInitial = lastKnownNextBid !== null ? getNextWholeBid(lastKnownNextBid, displayBid) : 'unknown';
      log(`🟢 ARMED! Watching next bid input for changes.`, 'success');
      log(`   Current next bid: ₹${roundedInitial} | Display: ₹${displayBid || 'unknown'} | Room: ${syncRoom}`, 'info');
      startObserver();
      startConfirmObserver();
      const pollSpeed = parseInt(document.getElementById('ireps-bot-poll-input')?.value) || 30;
      startPolling(pollSpeed);
      chrome.runtime.sendMessage({ action: 'startSyncListener', room: syncRoom });
    } else {
      awaitingConfirmClick = false;
      awaitingReflectionOf = null;
      ourActiveBid = null;
      ourLeadRate = null;
      weAreLeading = false;
      if (confirmPollTimer) {
        clearInterval(confirmPollTimer);
        confirmPollTimer = null;
      }
      log('🔴 DISARMED. Monitoring stopped.', 'warn');
      stopObserver();
      stopConfirmObserver();
      stopPolling();
      chrome.runtime.sendMessage({ action: 'stopSyncListener' });
    }
    updateOverlayStatus();
    chrome.storage.local.set({ isArmed: armed });
  }

  // ── Observer state management (mutually exclusive with Armed) ──
  function setObserver(observing) {
    if (observing && isArmed) {
      setArmed(false);
    }
    isObserver = observing;
    if (observing) {
      lastObservedNextBid = readNextBidAmount();
      lastObservedCurrentBid = readCurrentBidForDisplay();
      const targetBid = lastObservedNextBid !== null ? getNextWholeBid(lastObservedNextBid, lastObservedCurrentBid) : null;
      log(`👁️ OBSERVER ACTIVE! Sending bid updates to room "${syncRoom}" (read-only).`, 'success');
      if (lastObservedNextBid !== null) {
        chrome.runtime.sendMessage({
          action: 'observerPublish',
          room: syncRoom,
          payload: {
            nextBid: lastObservedNextBid,
            currentBid: lastObservedCurrentBid,
            targetBid,
            ts: Date.now(),
            senderId: instanceId
          }
        });
      }
      startObserver();
      const pollSpeed = parseInt(document.getElementById('ireps-bot-poll-input')?.value) || 30;
      startPolling(pollSpeed);
    } else {
      lastObservedNextBid = null;
      lastObservedCurrentBid = null;
      log('👁️ OBSERVER STOPPED.', 'warn');
      stopObserver();
      stopPolling();
    }
    updateOverlayStatus();
    chrome.storage.local.set({ isObserver: observing });
  }

  // ═══════════════════════════════════════════════════
  //  STATIC BID LOCK SYSTEM (5s delay -> 45s freeze)
  // ═══════════════════════════════════════════════════

  function isSubmitElement(el) {
    if (!el) return false;
    if (overlay && overlay.contains(el)) return false;

    // Check configured bidButton selector
    if (selectorConfig?.bidButton) {
      try {
        const configuredBtn = getEl(selectorConfig.bidButton);
        if (configuredBtn && (el === configuredBtn || configuredBtn.contains(el))) {
          return true;
        }
      } catch {}
    }

    // Check if element or ancestor is a button or submit element
    const btn = el.closest?.('button, input[type="submit"], input[type="button"], a[onclick*="bid" i], a[onclick*="submit" i], [role="button"]');
    if (btn) return true;

    const tag = el.tagName?.toUpperCase();
    if (tag === 'BUTTON') return true;
    if (tag === 'INPUT' && (el.type === 'submit' || el.type === 'button')) return true;

    return false;
  }

  function blockPageInteraction(e) {
    if (!isLocked) return;
    if (overlay && overlay.contains(e.target)) return;

    // Prevent form submission events
    if (e.type === 'submit') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return false;
    }

    // Prevent Enter key in inputs from submitting the form
    if (e.type === 'keydown' && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      return false;
    }

    // Block clicks and touches on the submit bid button
    // (The bid box input is NOT blocked so users can freely click and type in it!)
    if (isSubmitElement(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return false;
    }
  }

  function startLockSequence() {
    if (lockState !== 'idle') return;

    lockState = 'countdown';
    lockCountdownRemaining = lockDelay;
    updateOverlayStatus();

    if (lockCountdownTimer) clearInterval(lockCountdownTimer);
    lockCountdownTimer = setInterval(() => {
      lockCountdownRemaining--;
      if (lockCountdownRemaining <= 0) {
        clearInterval(lockCountdownTimer);
        lockCountdownTimer = null;
        engageStaticLock();
      } else {
        updateOverlayStatus();
      }
    }, 1000);
  }

  function cancelLockSequence(reason = 'User cancelled') {
    if (lockCountdownTimer) {
      clearInterval(lockCountdownTimer);
      lockCountdownTimer = null;
    }
    if (lockState === 'locked') {
      releaseStaticLock(reason);
      return;
    }
    lockState = 'idle';
    lockCountdownRemaining = 0;
    updateOverlayStatus();
  }

  function engageStaticLock() {
    lockState = 'locked';
    isLocked = true;
    lockDurationRemaining = lockDuration;

    // Inform MAIN world network interceptor to block XHR/fetch bid requests & button clicks
    window.postMessage({ type: 'nl-set-lock', isLocked: true }, '*');

    // Register capturing event blockers on window & document for submit buttons and form submissions
    // (The bid box remains fully active, clickable, and typable)
    for (const evt of blockedEvents) {
      window.addEventListener(evt, blockPageInteraction, { capture: true, passive: false });
      document.addEventListener(evt, blockPageInteraction, { capture: true, passive: false });
    }

    updateOverlayStatus();

    // Duration timer
    if (lockDurationTimer) clearInterval(lockDurationTimer);
    lockDurationTimer = setInterval(() => {
      lockDurationRemaining--;
      if (lockDurationRemaining <= 0) {
        clearInterval(lockDurationTimer);
        lockDurationTimer = null;
        releaseStaticLock('Timer finished');
      } else {
        updateOverlayStatus();
      }
    }, 1000);
  }

  function releaseStaticLock(reason = 'Timer finished') {
    if (lockDurationTimer) {
      clearInterval(lockDurationTimer);
      lockDurationTimer = null;
    }
    if (lockCountdownTimer) {
      clearInterval(lockCountdownTimer);
      lockCountdownTimer = null;
    }

    isLocked = false;
    lockState = 'idle';
    lockCountdownRemaining = 0;
    lockDurationRemaining = 0;

    // Remove capturing event blockers
    for (const evt of blockedEvents) {
      window.removeEventListener(evt, blockPageInteraction, { capture: true, passive: false });
      document.removeEventListener(evt, blockPageInteraction, { capture: true, passive: false });
    }

    // Inform MAIN world network interceptor
    window.postMessage({ type: 'nl-set-lock', isLocked: false }, '*');

    // Synchronize next bid reading so stale jumps are ignored
    lastKnownNextBid = readNextBidAmount();

    updateOverlayStatus();
  }

  // ═══════════════════════════════════════════════════
  //  OVERLAY UI — floating control panel on the page
  // ═══════════════════════════════════════════════════

  let overlay = null;
  let logContainer = null;

  function createOverlay() {
    overlay = document.createElement('div');
    overlay.id = 'ireps-bot-overlay';
    overlay.innerHTML = `
      <div class="ireps-bot-header">
        <span class="ireps-bot-logo">⚡</span>
        <span class="ireps-bot-title">Nik-lamb</span>
        <button id="ireps-bot-minimize" class="ireps-bot-btn-icon" title="Minimize">─</button>
      </div>
      <div class="ireps-bot-body" id="ireps-bot-body">
        <div class="ireps-bot-status" id="ireps-bot-status">
          <span class="ireps-bot-dot" id="ireps-bot-dot"></span>
          <span id="ireps-bot-status-text">DISARMED</span>
        </div>
        <div class="ireps-bot-info">
          <div class="ireps-bot-info-row">
            <span>Current Bid:</span>
            <span id="ireps-bot-current-bid">—</span>
          </div>
          <div class="ireps-bot-info-row">
            <span>Next Bid:</span>
            <span id="ireps-bot-next-bid">—</span>
          </div>
          <div class="ireps-bot-info-row">
            <span>Bids Placed:</span>
            <span id="ireps-bot-bid-count">0</span>
          </div>
          <div class="ireps-bot-info-row">
            <span>Max Limit:</span>
            <span id="ireps-bot-max-limit">∞</span>
          </div>
        </div>
        <div class="ireps-bot-controls">
          <button id="ireps-bot-arm" class="ireps-bot-btn ireps-bot-btn-arm">⚡ ARM</button>
          <button id="ireps-bot-disarm" class="ireps-bot-btn ireps-bot-btn-disarm" style="display:none;">🛑 DISARM</button>
          <button id="ireps-bot-observer" class="ireps-bot-btn ireps-bot-btn-observer">👁️ Log as Observer</button>
          <button id="ireps-bot-stop-observer" class="ireps-bot-btn ireps-bot-btn-stop-observer" style="display:none;">🛑 Stop Observer</button>
          <button id="ireps-bot-lock" class="ireps-bot-btn ireps-bot-btn-lock">🔒 LOCK BID</button>
          <button id="ireps-bot-setup" class="ireps-bot-btn ireps-bot-btn-setup">⚙️ Setup</button>
        </div>
        <div class="ireps-bot-setup-panel" id="ireps-bot-setup-panel" style="display:none;">
          <p class="ireps-bot-setup-hint">Click a button below, then click the element on the page.</p>
          <div class="ireps-bot-selector-row">
            <button data-field="currentBidDisplay" class="ireps-bot-sel-btn">📊 Current Bid (display)</button>
            <span class="ireps-bot-sel-status" id="sel-status-currentBidDisplay">❌</span>
          </div>
          <div class="ireps-bot-selector-row">
            <button data-field="nextBidInput" class="ireps-bot-sel-btn">🔔 Next Bid Value (trigger)</button>
            <span class="ireps-bot-sel-status" id="sel-status-nextBidInput">❌</span>
          </div>
          <div class="ireps-bot-selector-row">
            <button data-field="bidAmountInput" class="ireps-bot-sel-btn">✏️ Bid Amount Input (fill)</button>
            <span class="ireps-bot-sel-status" id="sel-status-bidAmountInput">❌</span>
          </div>
          <div class="ireps-bot-selector-row">
            <button data-field="bidButton" class="ireps-bot-sel-btn">🖱️ Submit Button</button>
            <span class="ireps-bot-sel-status" id="sel-status-bidButton">❌</span>
          </div>
          <div class="ireps-bot-input-row">
            <label for="ireps-bot-max-input">Max Bid Limit (₹):</label>
            <input type="number" id="ireps-bot-max-input" placeholder="No limit" />
          </div>
          <div class="ireps-bot-input-row">
            <label for="ireps-bot-max-jump-input">Max Jump Limit (₹):</label>
            <input type="number" id="ireps-bot-max-jump-input" placeholder="No limit" />
          </div>
          <div class="ireps-bot-input-row">
            <label for="ireps-bot-poll-input">Poll Speed (ms):</label>
            <input type="number" id="ireps-bot-poll-input" value="30" min="20" max="2000" />
          </div>
          <div class="ireps-bot-input-row">
            <label for="ireps-bot-sync-room">Sync Room ID:</label>
            <input type="text" id="ireps-bot-sync-room" value="nl-sync-default" placeholder="nl-sync-default" />
          </div>

          <button id="ireps-bot-save-config" class="ireps-bot-btn ireps-bot-btn-save">💾 Save Config</button>
        </div>
        <div class="ireps-bot-log" id="ireps-bot-log">
          <div class="ireps-bot-log-header">Activity Log</div>
          <div class="ireps-bot-log-entries" id="ireps-bot-log-entries"></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    // Make overlay draggable
    makeDraggable(overlay, overlay.querySelector('.ireps-bot-header'));

    // Wire up buttons
    overlay.querySelector('#ireps-bot-minimize').addEventListener('click', toggleMinimize);
    overlay.querySelector('#ireps-bot-arm').addEventListener('click', () => {
      if (isObserver) return;
      setArmed(true);
    });
    overlay.querySelector('#ireps-bot-disarm').addEventListener('click', () => setArmed(false));
    overlay.querySelector('#ireps-bot-observer').addEventListener('click', () => {
      if (isArmed) return;
      setObserver(true);
    });
    overlay.querySelector('#ireps-bot-stop-observer').addEventListener('click', () => setObserver(false));
    overlay.querySelector('#ireps-bot-lock').addEventListener('click', () => {
      if (lockState === 'idle') {
        startLockSequence();
      } else {
        cancelLockSequence('Unlocked by user');
      }
    });

    overlay.querySelector('#ireps-bot-setup').addEventListener('click', toggleSetupPanel);
    overlay.querySelector('#ireps-bot-save-config').addEventListener('click', saveConfig);

    // Max bid input
    overlay.querySelector('#ireps-bot-max-input').addEventListener('change', (e) => {
      const val = parseFloat(e.target.value);
      maxBidLimit = isNaN(val) || val <= 0 ? Infinity : val;
      updateOverlayStatus();
    });

    // Max jump input
    overlay.querySelector('#ireps-bot-max-jump-input').addEventListener('change', (e) => {
      const val = parseFloat(e.target.value);
      maxJumpLimit = isNaN(val) || val <= 0 ? Infinity : val;
    });

    // Setup selector buttons
    overlay.querySelectorAll('.ireps-bot-sel-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        startSelectingElement(btn.dataset.field);
      });
    });

    logContainer = overlay.querySelector('#ireps-bot-log-entries');
  }

  function toggleMinimize() {
    const body = overlay.querySelector('#ireps-bot-body');
    const btn = overlay.querySelector('#ireps-bot-minimize');
    if (body.style.display === 'none') {
      body.style.display = '';
      btn.textContent = '─';
    } else {
      body.style.display = 'none';
      btn.textContent = '□';
    }
  }

  function toggleSetupPanel() {
    const panel = overlay.querySelector('#ireps-bot-setup-panel');
    const isShowing = panel.style.display !== 'none';
    panel.style.display = isShowing ? 'none' : 'block';
  }

  function updateOverlayStatus() {
    const dot = document.getElementById('ireps-bot-dot');
    const text = document.getElementById('ireps-bot-status-text');
    const armBtn = document.getElementById('ireps-bot-arm');
    const disarmBtn = document.getElementById('ireps-bot-disarm');
    const observerBtn = document.getElementById('ireps-bot-observer');
    const stopObserverBtn = document.getElementById('ireps-bot-stop-observer');
    const lockBtn = document.getElementById('ireps-bot-lock');

    if (!dot || !text) return;

    if (lockState === 'countdown') {
      dot.className = 'ireps-bot-dot ireps-bot-dot-locking';
      text.textContent = `LOCKING IN ${lockCountdownRemaining}s...`;
    } else if (lockState === 'locked') {
      dot.className = 'ireps-bot-dot ireps-bot-dot-locked';
      text.textContent = `STATIC LOCK (${lockDurationRemaining}s)`;
    } else if (isArmed) {
      dot.className = 'ireps-bot-dot ireps-bot-dot-armed';
      if (weAreLeading && ourActiveBid !== null) {
        text.textContent = `LEADING (₹${ourActiveBid.toLocaleString('en-IN')}) 🏆`;
      } else {
        text.textContent = 'ARMED — WATCHING';
      }
    } else if (isObserver) {
      dot.className = 'ireps-bot-dot ireps-bot-dot-observer';
      text.textContent = 'OBSERVER — SENDING';
    } else {
      dot.className = 'ireps-bot-dot ireps-bot-dot-disarmed';
      text.textContent = 'DISARMED';
    }

    if (isArmed) {
      if (armBtn) armBtn.style.display = 'none';
      if (disarmBtn) disarmBtn.style.display = '';
    } else {
      if (armBtn) {
        armBtn.style.display = '';
        armBtn.disabled = isObserver;
      }
      if (disarmBtn) disarmBtn.style.display = 'none';
    }

    if (isObserver) {
      if (observerBtn) observerBtn.style.display = 'none';
      if (stopObserverBtn) stopObserverBtn.style.display = '';
    } else {
      if (observerBtn) {
        observerBtn.style.display = '';
        observerBtn.disabled = isArmed;
      }
      if (stopObserverBtn) stopObserverBtn.style.display = 'none';
    }

    if (lockBtn) {
      if (lockState === 'countdown') {
        lockBtn.className = 'ireps-bot-btn ireps-bot-btn-lock is-counting';
        lockBtn.textContent = `⏳ CANCEL (${lockCountdownRemaining}s)`;
      } else if (lockState === 'locked') {
        lockBtn.className = 'ireps-bot-btn ireps-bot-btn-lock is-locked';
        lockBtn.textContent = `🔓 UNLOCK (${lockDurationRemaining}s)`;
      } else {
        lockBtn.className = 'ireps-bot-btn ireps-bot-btn-lock';
        lockBtn.textContent = '🔒 LOCK BID';
      }
    }

    const limitEl = document.getElementById('ireps-bot-max-limit');
    if (limitEl) limitEl.textContent = maxBidLimit === Infinity ? '∞' : `₹${maxBidLimit.toLocaleString('en-IN')}`;
  }

  function updateOverlayCurrentBid(current, next) {
    const curEl = document.getElementById('ireps-bot-current-bid');
    const nextEl = document.getElementById('ireps-bot-next-bid');
    const countEl = document.getElementById('ireps-bot-bid-count');
    if (curEl) {
      if (weAreLeading && ourActiveBid !== null) {
        curEl.textContent = `₹${ourActiveBid.toLocaleString('en-IN')} (YOU 🏆)`;
      } else if (current !== null) {
        curEl.textContent = `₹${current.toLocaleString('en-IN')}`;
      } else {
        curEl.textContent = '—';
      }
    }
    if (nextEl) nextEl.textContent = next !== null ? `₹${next.toLocaleString('en-IN')}` : '—';
    if (countEl) countEl.textContent = bidCount;
  }

  function updateOverlayLog(entry) {
    if (!logContainer) return;
    const div = document.createElement('div');
    div.className = `ireps-bot-log-entry ireps-bot-log-${entry.type}`;
    div.textContent = `[${entry.time}] ${entry.msg}`;
    logContainer.appendChild(div);
    logContainer.scrollTop = logContainer.scrollHeight;
  }

  // ── Draggable ──
  function makeDraggable(element, handle) {
    let offsetX = 0, offsetY = 0, isDragging = false;

    handle.addEventListener('mousedown', (e) => {
      isDragging = true;
      offsetX = e.clientX - element.getBoundingClientRect().left;
      offsetY = e.clientY - element.getBoundingClientRect().top;
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      element.style.left = (e.clientX - offsetX) + 'px';
      element.style.top = (e.clientY - offsetY) + 'px';
      element.style.right = 'auto';
      element.style.bottom = 'auto';
    });

    document.addEventListener('mouseup', () => {
      isDragging = false;
    });
  }

  // ═══════════════════════════════════════════════
  //  ELEMENT SELECTOR MODE (point-and-click setup)
  // ═══════════════════════════════════════════════

  function startSelectingElement(field) {
    isSelectingMode = true;
    selectingField = field;
    document.body.style.cursor = 'crosshair';
    log(`🎯 Click on the "${field}" element on the page...`, 'info');

    // Add highlight on hover
    document.addEventListener('mouseover', onHoverHighlight, true);
    document.addEventListener('mouseout', onHoverUnhighlight, true);
    document.addEventListener('click', onSelectElement, true);
  }

  function onHoverHighlight(e) {
    if (!isSelectingMode) return;
    if (overlay && overlay.contains(e.target)) return;

    if (highlightedEl) highlightedEl.style.outline = '';
    highlightedEl = e.target;
    highlightedEl.style.outline = '3px solid #00ff88';
  }

  function onHoverUnhighlight(e) {
    if (highlightedEl) highlightedEl.style.outline = '';
  }

  function onSelectElement(e) {
    if (!isSelectingMode) return;
    if (overlay && overlay.contains(e.target)) return;

    e.preventDefault();
    e.stopPropagation();

    const target = e.target;
    const selector = generateSelector(target);

    if (!selectorConfig) selectorConfig = { ...DEFAULT_SELECTORS };
    selectorConfig[selectingField] = selector;

    log(`✅ ${selectingField} = "${selector}"`, 'success');

    // Update status icon
    const statusEl = document.getElementById(`sel-status-${selectingField}`);
    if (statusEl) statusEl.textContent = '✅';

    // Cleanup
    if (highlightedEl) highlightedEl.style.outline = '';
    document.body.style.cursor = '';
    document.removeEventListener('mouseover', onHoverHighlight, true);
    document.removeEventListener('mouseout', onHoverUnhighlight, true);
    document.removeEventListener('click', onSelectElement, true);
    isSelectingMode = false;
    selectingField = null;
  }

  // ── Generate a CSS selector for an element ──
  function generateSelector(el) {
    // Prefer ID
    if (el.id) return `#${CSS.escape(el.id)}`;

    // Try name attribute (common in form elements)
    if (el.name) return `${el.tagName.toLowerCase()}[name="${CSS.escape(el.name)}"]`;

    // Build a path using nth-child
    const parts = [];
    let current = el;
    while (current && current !== document.body) {
      let selector = current.tagName.toLowerCase();
      if (current.id) {
        parts.unshift(`#${CSS.escape(current.id)}`);
        break;
      }
      if (current.className && typeof current.className === 'string') {
        const classes = current.className.trim().split(/\s+/).filter(c => c.length > 0 && !c.startsWith('ireps-bot'));
        if (classes.length > 0) {
          selector += '.' + classes.map(c => CSS.escape(c)).join('.');
        }
      }
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(c => c.tagName === current.tagName);
        if (siblings.length > 1) {
          const index = siblings.indexOf(current) + 1;
          selector += `:nth-of-type(${index})`;
        }
      }
      parts.unshift(selector);
      current = current.parentElement;
    }
    return parts.join(' > ');
  }

  // ── Save config to chrome.storage ──
  function saveConfig() {
    const maxInput = document.getElementById('ireps-bot-max-input');
    const maxJumpInput = document.getElementById('ireps-bot-max-jump-input');
    const pollInput = document.getElementById('ireps-bot-poll-input');
    const syncRoomInput = document.getElementById('ireps-bot-sync-room');

    const val = parseFloat(maxInput?.value);
    maxBidLimit = isNaN(val) || val <= 0 ? Infinity : val;

    const jumpVal = parseFloat(maxJumpInput?.value);
    maxJumpLimit = isNaN(jumpVal) || jumpVal <= 0 ? Infinity : jumpVal;

    lockDelay = 5;
    lockDuration = 45;

    const pollSpeed = parseInt(pollInput?.value) || 30;
    syncRoom = (syncRoomInput?.value || 'nl-sync-default').trim() || 'nl-sync-default';

    const config = {
      selectors: selectorConfig,
      maxBidLimit: maxBidLimit === Infinity ? null : maxBidLimit,
      maxJumpLimit: maxJumpLimit === Infinity ? null : maxJumpLimit,
      lockDelay,
      lockDuration,
      pollSpeed,
      syncRoom
    };

    chrome.storage.local.set({ nlConfig: config }, () => {
      log('💾 Configuration saved!', 'success');
      updateOverlayStatus();
    });
  }

  // ── Load config from chrome.storage ──
  function loadConfig(callback) {
    chrome.storage.local.get(['nlConfig', 'isArmed'], (data) => {
      if (data.nlConfig) {
        selectorConfig = data.nlConfig.selectors || { ...DEFAULT_SELECTORS };
        maxBidLimit = data.nlConfig.maxBidLimit || Infinity;
        maxJumpLimit = data.nlConfig.maxJumpLimit || Infinity;
        lockDelay = 5;
        lockDuration = 45;

        // Update UI
        const maxInput = document.getElementById('ireps-bot-max-input');
        if (maxInput && maxBidLimit !== Infinity) maxInput.value = maxBidLimit;

        const maxJumpInput = document.getElementById('ireps-bot-max-jump-input');
        if (maxJumpInput && maxJumpLimit !== Infinity) maxJumpInput.value = maxJumpLimit;

        const pollInput = document.getElementById('ireps-bot-poll-input');
        if (pollInput) pollInput.value = data.nlConfig.pollSpeed || 30;

        syncRoom = data.nlConfig.syncRoom || 'nl-sync-default';
        const syncRoomInput = document.getElementById('ireps-bot-sync-room');
        if (syncRoomInput) syncRoomInput.value = syncRoom;

        // Update selector status icons
        for (const field of ['currentBidDisplay', 'nextBidInput', 'bidAmountInput', 'bidButton']) {
          const statusEl = document.getElementById(`sel-status-${field}`);
          if (statusEl) statusEl.textContent = selectorConfig[field] ? '✅' : '❌';
        }

        log('📂 Config loaded from storage', 'info');
      }

      if (callback) callback(data);
    });
  }

  // ── Listen for messages from popup ──
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'getStatus') {
      const rawNext = readNextBidAmount();
      const rawCurrent = readCurrentBidForDisplay();
      sendResponse({
        isArmed,
        isObserver,
        syncRoom,
        bidCount,
        maxBidLimit: maxBidLimit === Infinity ? null : maxBidLimit,
        maxJumpLimit: maxJumpLimit === Infinity ? null : maxJumpLimit,
        currentBid: rawCurrent,
        nextBid: rawNext !== null ? getNextWholeBid(rawNext, rawCurrent) : null,
        weAreLeading,
        leadingBidAmount: ourActiveBid,
        configured: !!(selectorConfig?.nextBidInput && selectorConfig?.bidAmountInput && selectorConfig?.bidButton),
        lockState,
        isLocked,
        lockCountdownRemaining,
        lockDurationRemaining
      });
    } else if (message.action === 'arm') {
      if (isObserver) {
        sendResponse({ ok: false, error: 'Cannot be Armed and Observer at the same time' });
      } else {
        setArmed(true);
        sendResponse({ ok: true, isArmed: true });
      }
    } else if (message.action === 'disarm') {
      setArmed(false);
      sendResponse({ ok: true });
    } else if (message.action === 'startObserver') {
      if (isArmed) {
        sendResponse({ ok: false, error: 'Cannot be Armed and Observer at the same time' });
      } else {
        setObserver(true);
        sendResponse({ ok: true, isObserver: true });
      }
    } else if (message.action === 'stopObserver') {
      setObserver(false);
      sendResponse({ ok: true, isObserver: false });
    } else if (message.action === 'observerUpdate') {
      if (isArmed && !isLocked && message.data && message.data.senderId !== instanceId) {
        const remoteNext = message.data.nextBid;
        const remoteCur = message.data.currentBid ?? null;
        if (remoteNext !== null && remoteNext !== undefined) {
          lastObserverUpdateAt = Date.now();
          const remoteTarget = message.data.targetBid ?? getNextWholeBid(remoteNext, remoteCur);
          log(`📡 [FROM OBSERVER] Next ₹${remoteNext} (Target ₹${remoteTarget})`, 'alert');
          checkAndBid('observer', remoteNext, remoteCur);
        }
      }
      sendResponse({ ok: true });
    } else if (message.action === 'setMaxLimit') {
      maxBidLimit = message.value || Infinity;
      const maxInput = document.getElementById('ireps-bot-max-input');
      if (maxInput) maxInput.value = maxBidLimit === Infinity ? '' : maxBidLimit;
      saveConfig();
      sendResponse({ ok: true });
    } else if (message.action === 'triggerLock') {
      startLockSequence();
      sendResponse({ ok: true, lockState });
    } else if (message.action === 'cancelLock') {
      cancelLockSequence('Unlocked from popup');
      sendResponse({ ok: true, lockState });
    } else if (message.action === 'toggleLock') {
      if (lockState === 'idle') {
        startLockSequence();
      } else {
        cancelLockSequence('Unlocked from popup');
      }
      sendResponse({ ok: true, lockState });
    }
    return true;
  });

  // ═══════════════════════════════════
  //  INIT
  // ═══════════════════════════════════

  function init() {
    createOverlay();
    chrome.storage.local.set({ isArmed: false, isObserver: false });
    loadConfig(() => {
      log('🚀 Nik-lamb loaded!', 'success');
      log('⚙️ Click "Setup" to configure element selectors.', 'info');

      // Check if selectors are configured
      if (selectorConfig?.nextBidInput && selectorConfig?.bidAmountInput && selectorConfig?.bidButton) {
        log('✅ Selectors configured. Ready to arm.', 'success');
      } else {
        log('⚠️ Selectors not configured. Use Setup to point at page elements.', 'warn');
      }
    });
  }

  // Wait for page to be fully ready
  if (document.readyState === 'complete') {
    init();
  } else {
    window.addEventListener('load', init);
  }

})();
