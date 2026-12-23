(() => {
  const extensionApi = globalThis.browser ?? globalThis.chrome
  const {findIncomingBlocks, mergeText} = globalThis.TextareaMerge
  let timer
  let lastSentUrl = ''
  let githubPrompt
  let syncedDocumentName = ''
  let actionsDocumentNameInput
  let refreshActionsSaveButton = () => {}
  let documentArticle
  let documentIsDirty = false
  let autoSaveTimer
  let autoSaveInFlight = false
  let autoSaveDueAt = 0
  let toastHost
  let toastTimer
  // When the oldest edit not yet saved was made, for the autosave's max wait.
  let dirtySince = 0
  // Gist writes left in this tab's budget, refilled over time.
  let saveTokens
  let saveTokensUpdatedAt = 0
  let remotePollTimer
  let nextRemotePollAt = 0
  // The Gist copy this tab's text was last in step with: the base for merges.
  let syncedBaseUrl = ''
  let extensionDetached = false
  const DETACHED_MESSAGE = 'Textarea Sync was updated. Reload this page to keep syncing.'
  // Autosave runs once typing pauses, and at least this often while it goes on.
  const AUTO_SAVE_DELAY = 2500
  const MAX_AUTO_SAVE_WAIT = 20000
  // GitHub allows 500 content-creating requests an hour. A budget of 10
  // saves, refilled one per 8s, keeps bursts quick and stays under it.
  const SAVE_BUDGET = 10
  const SAVE_REFILL_INTERVAL = 8000
  // Unchanged Gist reads come back 304 and cost no rate limit, so this is cheap.
  const REMOTE_POLL_INTERVAL = 10000
  const MERGE_TOAST_DURATION = 6000
  const INDENT = '  '
  // Remembers which synced document this tab holds, so a refresh before the
  // next autosave, when the URL no longer matches the Gist, keeps the link.
  const TAB_LINK_KEY = 'textareaSync.tabLink'
  // Share of lines two documents must have in common to offer a reconnect.
  const SIMILARITY_THRESHOLD = 0.5
  let reconnectPrompt
  saveTokens = SAVE_BUDGET
  saveTokensUpdatedAt = Date.now()

  // Each setting hides one textarea.my menu item and defaults to on.

  const HIDDEN_MENU_ITEMS = {
    hideShareLink: '#share-link',
    hideSaveAsText: '#save-as-text',
    hideGitHubLink: '#menu a[href^="https://github.com/antonmedv/textarea"]',
  }

  // Widths for the actions menu, picked on the sync settings page.

  const MENU_SIZE_KEY = 'actionsMenuSize'
  const MENU_WIDTHS = {
    compact: '240px',
    wide: '420px',
    'extra-wide': '560px',
  }
  let menuItemsStyle
  let documentNameBadge
  let documentNameText
  let autoSaveProgress

  // Reloading or updating the extension orphans this script, and every later
  // sendMessage throws synchronously. Stop the timers and ask for a reload.
  function detachFromExtension() {
    if (extensionDetached) return
    extensionDetached = true
    clearTimeout(timer)
    clearTimeout(autoSaveTimer)
    autoSaveDueAt = 0
    refreshAutoSaveProgress()
    clearInterval(remotePollTimer)
    showToast(DETACHED_MESSAGE)
  }

  function isDetachedError(error) {
    if (!extensionApi?.runtime?.id) return true
    return /Extension context invalidated|Receiving end does not exist/i
      .test(String(error?.message || error))
  }

  function sendMessage(message) {
    if (extensionDetached) return Promise.reject(new Error(DETACHED_MESSAGE))
    try {
      return Promise.resolve(extensionApi.runtime.sendMessage(message)).catch(error => {
        if (isDetachedError(error)) detachFromExtension()
        throw error
      })
    } catch (error) {
      if (isDetachedError(error)) detachFromExtension()
      return Promise.reject(new Error(extensionDetached ? DETACHED_MESSAGE : error.message))
    }
  }

  function applyMenuSettings(settings) {
    if (!menuItemsStyle) {
      menuItemsStyle = document.createElement('style')
      document.documentElement.append(menuItemsStyle)
    }
    const selectors = Object.entries(HIDDEN_MENU_ITEMS)
      .filter(([key]) => settings[key] !== false)
      .map(([, selector]) => selector)
    const rules = []
    if (selectors.length) rules.push(`${selectors.join(', ')} { display: none !important; }`)
    const width = MENU_WIDTHS[settings[MENU_SIZE_KEY]]
    if (width) rules.push(`#menu { width: min(calc(100vw - 32px), ${width}) !important; }`)
    menuItemsStyle.textContent = rules.join('\n')
  }

  function loadMenuSettings() {
    extensionApi.storage.local.get([...Object.keys(HIDDEN_MENU_ITEMS), MENU_SIZE_KEY])
      .then(applyMenuSettings)
      .catch(() => applyMenuSettings({}))
  }

  function applySyncedDocumentTitle() {
    if (documentNameBadge) {
      documentNameText.textContent = syncedDocumentName
      documentNameBadge.hidden = !syncedDocumentName
    }
    const title = documentIsDirty ? `* ${syncedDocumentName}` : syncedDocumentName
    if (title && document.title !== title) {
      document.title = title
    }
  }

  function setDocumentDirty(dirty) {
    documentIsDirty = Boolean(dirty && syncedDocumentName)
    if (documentIsDirty && !dirtySince) dirtySince = Date.now()
    if (!documentIsDirty) {
      dirtySince = 0
      // Nothing is left to save, so a pending autosave would do nothing.
      clearTimeout(autoSaveTimer)
      autoSaveDueAt = 0
    }
    applySyncedDocumentTitle()
    refreshAutoSaveProgress()
    refreshActionsSaveButton()
  }

  function showToast(message, duration = 2500) {
    if (!toastHost) {
      toastHost = document.createElement('div')
      const shadow = toastHost.attachShadow({mode: 'closed'})
      const style = document.createElement('style')
      style.textContent = `
        :host {
          all: initial;
          bottom: max(12px, env(safe-area-inset-bottom));
          left: max(12px, env(safe-area-inset-left));
          position: fixed;
          z-index: 2147483647;
        }
        p {
          background: rgba(38, 38, 38, .94);
          border-radius: 8px;
          box-shadow: 0 4px 16px rgba(0, 0, 0, .22);
          color: #fff;
          font: 600 12px/1.3 system-ui, sans-serif;
          margin: 0;
          opacity: 1;
          padding: 8px 12px;
          transition: opacity .3s ease;
        }
        p[data-hidden="true"] { opacity: 0; }
      `
      const text = document.createElement('p')
      text.setAttribute('role', 'status')
      text.setAttribute('aria-live', 'polite')
      shadow.append(style, text)
      toastHost.__text = text
      document.documentElement.append(toastHost)
    }
    const text = toastHost.__text
    text.textContent = message
    text.dataset.hidden = 'false'
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { text.dataset.hidden = 'true' }, duration)
  }

  async function autoSaveDocument() {
    if (extensionDetached || autoSaveInFlight || !documentIsDirty || !syncedDocumentName) return
    if (!location.hash || location.hash === '#new') return

    autoSaveInFlight = true
    let failed = false
    clearTimeout(autoSaveTimer)
    autoSaveDueAt = 0
    // Edits made from here on wait for the next save.
    dirtySince = Date.now()
    refreshAutoSaveProgress()
    try {
      // Pull in another device's edits first so this save cannot overwrite
      // them. A merge changes the text, which schedules the next save.
      if (await checkRemoteDocument() === 'merged') return
      const savedUrl = location.href
      spendSaveToken()
      const localResponse = await sendMessage({
        type: 'save-current',
        url: savedUrl,
        title: syncedDocumentName,
      })
      if (!localResponse?.ok) {
        throw new Error(localResponse?.error || 'Unable to capture the current document.')
      }
      const response = await sendMessage({
        type: 'sync-gist',
        documentName: syncedDocumentName,
      })
      if (!response?.ok) throw new Error(response?.error || 'Unable to save the document.')
      syncedDocumentName = response.documentName
      if (actionsDocumentNameInput && !actionsDocumentNameInput.matches(':focus')) {
        actionsDocumentNameInput.value = syncedDocumentName
      }
      syncedBaseUrl = response.url || syncedBaseUrl
      // Typing during the save left newer text that still needs saving.
      if (location.href === savedUrl) setDocumentDirty(false)
      showToast(`Saved ${syncedDocumentName}`)
    } catch (error) {
      // A failed save waits for the next edit rather than retrying in a loop.
      failed = true
      showToast(error.message)
    } finally {
      autoSaveInFlight = false
      if (documentIsDirty && !failed) scheduleAutoSave()
      refreshAutoSaveProgress()
    }
  }

  // The bar under the document name fills up as the autosave timer runs
  // down, and pulses while the save is in flight.
  function refreshAutoSaveProgress() {
    const bar = autoSaveProgress
    if (!bar) return
    const remaining = autoSaveDueAt - Date.now()
    if (autoSaveInFlight) {
      bar.dataset.state = 'saving'
      bar.style.transition = 'none'
      bar.style.transform = 'scaleX(1)'
    } else if (documentIsDirty && !extensionDetached && remaining > 0) {
      // Every reschedule restarts the countdown, so the bar starts empty.
      bar.dataset.state = 'counting'
      bar.style.transition = 'none'
      bar.style.transform = 'scaleX(0)'
      bar.getBoundingClientRect()
      bar.style.transition = `transform ${remaining}ms linear`
      bar.style.transform = 'scaleX(1)'
    } else {
      bar.dataset.state = 'idle'
      bar.style.transition = 'none'
      bar.style.transform = 'scaleX(0)'
    }
  }

  async function pollRemoteDocument() {
    if (extensionDetached || !syncedDocumentName || autoSaveInFlight || document.hidden) return
    return checkRemoteDocument({isStale: () => autoSaveInFlight})
  }

  // Reads the synced document from the Gist. When another device saved a
  // newer copy, an unedited tab loads it, and an edited one merges it in.
  // Resolves to 'loaded', 'merged' or undefined when nothing changed.
  async function checkRemoteDocument({isStale = () => false} = {}) {
    if (extensionDetached || !syncedDocumentName) return
    const response = await sendMessage({
      type: 'refresh-gist-document',
      documentName: syncedDocumentName,
    })
    if (!response?.ok || !response.document || isStale()) return
    const remoteDocument = response.document
    if (remoteDocument.updatedByDeviceId === response.deviceId) return
    if (remoteDocument.url === location.href) {
      syncedBaseUrl = remoteDocument.url
      return
    }

    if (!documentIsDirty) {
      showToast(`Loaded newer ${remoteDocument.name} from another device`)
      goToDocument(remoteDocument.url, {replace: true})
      return 'loaded'
    }
    if (remoteDocument.url === syncedBaseUrl) return
    return mergeRemoteDocument(remoteDocument, isStale)
  }

  async function mergeRemoteDocument(remoteDocument, isStale, source = 'from another device') {
    const [remoteText, baseText] = await Promise.all([
      decodeDocumentText(new URL(remoteDocument.url).hash),
      syncedBaseUrl
        ? decodeDocumentText(new URL(syncedBaseUrl).hash).catch(() => null)
        : null,
    ])
    if (!documentArticle || isStale()) return

    // Read the text only now so edits made during the fetch are kept.
    const localText = documentArticle.textContent
    const result = mergeText(baseText, localText, remoteText)
    syncedBaseUrl = remoteDocument.url
    if (result.text !== localText) replaceDocumentText(result.text, result.mapOffset)

    const conflicts = result.conflicts
      ? ` ${result.conflicts} conflict${result.conflicts === 1 ? '' : 's'} marked with <<< >>>.`
      : ''
    showToast(`Merged changes to ${remoteDocument.name} ${source}.${conflicts}`,
      MERGE_TOAST_DURATION)
    return 'merged'
  }

  // Swaps the editor's text for `text`, keeping the caret on its line.
  // textarea.my records an undo point on keydown, saves the URL on input and
  // redoes its markdown highlighting on keyup, so the edit goes through those.
  function replaceDocumentText(text, mapOffset) {
    const article = documentArticle
    const selection = getSelection()
    let caret = null
    if (selection?.rangeCount && article.contains(selection.focusNode)) {
      const before = document.createRange()
      before.selectNodeContents(article)
      before.setEnd(selection.focusNode, selection.focusOffset)
      caret = mapOffset(before.toString().length)
    }
    const key = {key: 'Unidentified', bubbles: true}
    article.dispatchEvent(new KeyboardEvent('keydown', key))
    article.textContent = text
    if (caret !== null && article.firstChild) {
      const offset = Math.min(caret, article.firstChild.length)
      selection.setBaseAndExtent(article.firstChild, offset, article.firstChild, offset)
    }
    article.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertReplacementText'}))
    article.dispatchEvent(new KeyboardEvent('keyup', key))
  }

  // Restarting the interval lets a manual check reset the countdown.

  function startRemotePolling() {
    clearInterval(remotePollTimer)
    nextRemotePollAt = Date.now() + REMOTE_POLL_INTERVAL
    remotePollTimer = setInterval(() => {
      nextRemotePollAt = Date.now() + REMOTE_POLL_INTERVAL
      pollRemoteDocumentQuietly()
    }, REMOTE_POLL_INTERVAL)
  }

  // textarea.my keeps the whole document in the URL hash, so pointing the
  // browser at another one only fires hashchange and the old text stays on
  // screen. Reload whenever the path is unchanged so the switch takes effect.
  function goToDocument(url, {replace = false} = {}) {
    const samePage = url.split('#')[0] === location.href.split('#')[0]
    if (replace) location.replace(url)
    else location.assign(url)
    if (samePage) location.reload()
  }

  function pollRemoteDocumentQuietly() {
    pollRemoteDocument().catch(() => {
      // The Gist may be unreachable, or the extension reloaded; retry on the next poll.
    })
  }

  function refillSaveTokens() {
    const now = Date.now()
    saveTokens = Math.min(SAVE_BUDGET,
      saveTokens + (now - saveTokensUpdatedAt) / SAVE_REFILL_INTERVAL)
    saveTokensUpdatedAt = now
  }

  function spendSaveToken() {
    refillSaveTokens()
    saveTokens = Math.max(0, saveTokens - 1)
  }

  function msUntilSaveToken() {
    refillSaveTokens()
    return saveTokens >= 1 ? 0 : Math.ceil((1 - saveTokens) * SAVE_REFILL_INTERVAL)
  }

  // Saves once typing pauses, at most MAX_AUTO_SAVE_WAIT after the oldest
  // unsaved edit, and never faster than the save budget allows. A save in
  // flight reschedules itself when it ends.
  function scheduleAutoSave() {
    if (extensionDetached || !syncedDocumentName || !documentIsDirty || autoSaveInFlight) return
    const now = Date.now()
    const untilMaxWait = (dirtySince || now) + MAX_AUTO_SAVE_WAIT - now
    const delay = Math.max(0, Math.min(AUTO_SAVE_DELAY, untilMaxWait), msUntilSaveToken())
    clearTimeout(autoSaveTimer)
    autoSaveDueAt = Date.now() + delay
    autoSaveTimer = setTimeout(() => {
      autoSaveDueAt = 0
      autoSaveDocument().catch(() => {
        // Autosave failures are surfaced through the toast.
      }).finally(refreshAutoSaveProgress)
    }, delay)
    refreshAutoSaveProgress()
  }

  function rememberTabLink() {
    try {
      if (!syncedDocumentName) {
        sessionStorage.removeItem(TAB_LINK_KEY)
        return
      }
      sessionStorage.setItem(TAB_LINK_KEY, JSON.stringify({
        name: syncedDocumentName,
        baseUrl: syncedBaseUrl,
        url: location.href,
      }))
    } catch {
      // Storage may be disabled for this site.
    }
  }

  function readTabLink() {
    try {
      return JSON.parse(sessionStorage.getItem(TAB_LINK_KEY))
    } catch {
      return null
    }
  }

  function linkDocument(name, baseUrl) {
    syncedDocumentName = name
    syncedBaseUrl = baseUrl
    if (actionsDocumentNameInput && !actionsDocumentNameInput.matches(':focus')) {
      actionsDocumentNameInput.value = syncedDocumentName
    }
  }

  // Runs once the exact-URL lookup has had its chance. A refresh of this tab
  // restores its remembered link; otherwise a recent document whose text is
  // close to this page's is offered for reconnecting.
  async function reconnectDocument() {
    if (extensionDetached || syncedDocumentName) return
    if (!location.hash || location.hash === '#new') return

    const link = readTabLink()
    if (typeof link?.name === 'string' && link.name && link.url === location.href) {
      linkDocument(link.name, typeof link.baseUrl === 'string' ? link.baseUrl : '')
      setDocumentDirty(location.href !== syncedBaseUrl)
      if (documentIsDirty) scheduleAutoSave()
      return
    }
    await suggestSimilarDocument()
  }

  function similarityLines(text) {
    return text.split('\n').map(line => line.trim()).filter(Boolean)
  }

  // Dice coefficient over the documents' non-blank lines.
  function textSimilarity(a, b) {
    const linesA = similarityLines(a)
    const linesB = similarityLines(b)
    if (!linesA.length || !linesB.length) return 0
    const counts = new Map()
    for (const line of linesA) counts.set(line, (counts.get(line) || 0) + 1)
    let common = 0
    for (const line of linesB) {
      const count = counts.get(line)
      if (!count) continue
      common++
      counts.set(line, count - 1)
    }
    return 2 * common / (linesA.length + linesB.length)
  }

  async function suggestSimilarDocument() {
    const text = await decodeDocumentText(location.hash).catch(() => '')
    if (!text.trim()) return
    const response = await sendMessage({type: 'get-recent-gist-documents'})
    if (!response?.ok || !Array.isArray(response.documents)) return

    let best = null
    for (const candidate of response.documents) {
      const candidateText = await decodeDocumentText(new URL(candidate.url).hash).catch(() => null)
      if (candidateText === null) continue
      const score = textSimilarity(text, candidateText)
      if (score >= SIMILARITY_THRESHOLD && score > (best?.score ?? 0)) best = {...candidate, score}
    }
    if (best && !syncedDocumentName && !extensionDetached) showReconnectPrompt(best)
  }

  // Reconnecting merges without a base: nothing on this page is dropped, and
  // lines that differ in the Gist copy come in marked for review.
  async function reconnectToDocument(name) {
    linkDocument(name, '')
    setDocumentDirty(true)
    const response = await sendMessage({type: 'refresh-gist-document', documentName: name})
    if (!response?.ok) throw new Error(response?.error || 'Unable to load the document.')
    const remoteDocument = response.document
    if (remoteDocument && remoteDocument.url !== location.href) {
      await mergeRemoteDocument(remoteDocument, () => false, 'from the Gist')
    } else {
      showToast(`Reconnected to ${name}`)
    }
    scheduleAutoSave()
  }

  function hideReconnectPrompt() {
    reconnectPrompt?.remove()
    reconnectPrompt = null
  }

  function showReconnectPrompt(match) {
    hideReconnectPrompt()
    const host = document.createElement('div')
    const shadow = host.attachShadow({mode: 'closed'})
    const style = document.createElement('style')
    style.textContent = `
      :host {
        all: initial;
        bottom: max(12px, env(safe-area-inset-bottom));
        position: fixed;
        right: max(12px, env(safe-area-inset-right));
        width: min(300px, calc(100vw - 24px));
        z-index: 2147483647;
      }
      aside {
        background: #292929;
        border: 1px solid rgba(255, 255, 255, .2);
        border-radius: 10px;
        box-shadow: 0 6px 24px rgba(0, 0, 0, .18);
        color: #eee;
        font: 14px/1.4 system-ui, sans-serif;
        padding: 14px;
      }
      strong { display: block; font-size: 15px; margin-bottom: 4px; overflow-wrap: anywhere; }
      p { margin: 0 0 12px; }
      div { display: flex; gap: 8px; }
      button {
        appearance: none;
        border: 0;
        border-radius: 7px;
        cursor: pointer;
        font: 600 13px/1.2 system-ui, sans-serif;
        min-height: 36px;
        padding: 8px 11px;
      }
      button:first-child { background: #0569fa; color: #fff; }
      button:last-child { background: transparent; color: #ccc; }
      button:disabled { cursor: default; opacity: .6; }
      button:focus-visible { outline: 2px solid #0569fa; outline-offset: 2px; }
    `
    const panel = document.createElement('aside')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', 'Reconnect document')
    const heading = document.createElement('strong')
    heading.textContent = `Reconnect to ${match.name}?`
    const description = document.createElement('p')
    description.textContent = `This page isn't synced, but ${Math.round(match.score * 100)}% of its ` +
      `lines match ${match.name}. Reconnecting merges the two; lines that differ are marked for review.`
    const actions = document.createElement('div')
    const reconnectButton = document.createElement('button')
    reconnectButton.type = 'button'
    reconnectButton.textContent = 'Reconnect'
    const dismissButton = document.createElement('button')
    dismissButton.type = 'button'
    dismissButton.textContent = 'Not now'
    actions.append(reconnectButton, dismissButton)
    panel.append(heading, description, actions)
    shadow.append(style, panel)
    document.documentElement.append(host)
    reconnectPrompt = host

    reconnectButton.addEventListener('click', () => {
      reconnectButton.disabled = true
      dismissButton.disabled = true
      reconnectToDocument(match.name)
        .then(hideReconnectPrompt)
        .catch(error => {
          description.textContent = error.message
          dismissButton.disabled = false
        })
    })
    dismissButton.addEventListener('click', hideReconnectPrompt)
  }

  // Hiding the tab is when another device is likely to pick the document up,
  // so the pending save runs now, without waiting out the budget.
  function flushAutoSave() {
    if (extensionDetached || !documentIsDirty || !syncedDocumentName || autoSaveInFlight) return
    autoSaveDocument().catch(() => {
      // Autosave failures are surfaced through the toast.
    })
  }

  // The page is going away, so the background does the whole save. It skips
  // the save when another device has changed the document since this tab's
  // copy, leaving the edits in this browser rather than overwriting.
  function flushOnPageHide() {
    if (extensionDetached || !documentIsDirty || !syncedDocumentName) return
    if (!location.hash || location.hash === '#new') return
    sendMessage({
      type: 'flush-gist-document',
      url: location.href,
      title: syncedDocumentName,
      documentName: syncedDocumentName,
      baseUrl: syncedBaseUrl,
    }).catch(() => {
      // Nothing more can be done from a page that is unloading.
    })
  }

  function loadSyncedDocumentTitle() {
    return sendMessage({
      type: 'get-gist-document-title',
      url: location.href,
    }).then(response => {
      if (response?.ok && response.name) {
        if (syncedDocumentName && response.name !== syncedDocumentName) {
          documentIsDirty = false
        }
        syncedDocumentName = response.name
        hideReconnectPrompt()
        // A name is found only when the Gist holds exactly this URL.
        if (!documentIsDirty) syncedBaseUrl = location.href
        if (actionsDocumentNameInput && !actionsDocumentNameInput.matches(':focus')) {
          actionsDocumentNameInput.value = syncedDocumentName
        }
        applySyncedDocumentTitle()
        refreshActionsSaveButton()
      }
    }).catch(() => {
      // The extension may have been reloaded while this tab stayed open.
    })
  }

  function openExtensionSettings(button, onError) {
    button.disabled = true
    sendMessage({type: 'open-sync-setup'})
      .then(response => {
        if (!response?.ok) throw new Error(response?.error || 'Unable to open extension settings.')
      })
      .catch(onError)
      .finally(() => { button.disabled = false })
  }

  async function saveCurrentDocument(button, status, requestedName = syncedDocumentName) {
    if (!location.hash || location.hash === '#new') {
      throw new Error('Start typing in the new document before saving it.')
    }

    button.disabled = true
    status.textContent = 'Saving…'
    try {
      if (documentIsDirty && await checkRemoteDocument() === 'merged') {
        status.textContent = 'Merged changes from another device. Review them, then save again.'
        return
      }
      const savedUrl = location.href
      spendSaveToken()
      const localResponse = await sendMessage({
        type: 'save-current',
        url: savedUrl,
        title: requestedName || syncedDocumentName || document.title,
      })
      if (!localResponse?.ok) {
        throw new Error(localResponse?.error || 'Unable to capture the current document.')
      }
      const response = await sendMessage({
        type: 'sync-gist',
        documentName: requestedName,
      })
      if (!response?.ok) throw new Error(response?.error || 'Unable to save the document.')
      syncedDocumentName = response.documentName
      if (actionsDocumentNameInput) actionsDocumentNameInput.value = syncedDocumentName
      syncedBaseUrl = response.url || syncedBaseUrl
      if (location.href === savedUrl) setDocumentDirty(false)
      else scheduleAutoSave()
      status.textContent = 'Saved.'
    } finally {
      button.disabled = false
      refreshActionsSaveButton()
    }
  }

  // Mirrors textarea.my's own decompress(): base64url, then deflate-raw, with
  // the article's inline style appended after a NUL.

  async function decodeDocumentText(hash) {
    const base64 = hash.replace(/^#/, '').replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
    const text = await new Response(stream).text()
    return text.split('\x00')[0]
  }

  function createExternalLinkIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('width', '12')
    svg.setAttribute('height', '12')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.6')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    const frame = document.createElementNS(svg.namespaceURI, 'path')
    frame.setAttribute('d', 'M9.5 2.5H13.5V6.5M13.5 2.5L7.5 8.5')
    const box = document.createElementNS(svg.namespaceURI, 'path')
    box.setAttribute('d', 'M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3')
    svg.append(frame, box)
    return svg
  }

  function createMenuIcon(pathData) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', '17')
    svg.setAttribute('height', '17')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.5')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    for (const d of pathData) {
      const path = document.createElementNS(svg.namespaceURI, 'path')
      path.setAttribute('d', d)
      svg.append(path)
    }
    return svg
  }

  // Adds the extension's actions to the bottom of textarea.my's own menu.
  // Items reuse the page's `.item` class so they follow its theme.

  function showActionsMenu() {
    const menu = document.querySelector('#menu')
    const menuButton = document.querySelector('#button')
    if (!menu || !menuButton) return

    const style = document.createElement('style')
    style.textContent = `
      #menu {
        --ts-top: #3a3834;
        --ts-bottom: #25231f;
        --ts-edge: #0d0c0a;
        --ts-highlight: rgba(255, 255, 255, .12);
        --ts-shade: rgba(0, 0, 0, .45);
        --ts-well: #1a1916;
        --ts-ink: #ece6da;
        background: linear-gradient(180deg, var(--ts-top), var(--ts-bottom));
        border: 1px solid var(--ts-edge);
        box-shadow:
          inset 0 1px 0 var(--ts-highlight),
          0 1px 0 rgba(0, 0, 0, .08),
          0 14px 34px rgba(0, 0, 0, .32),
          0 3px 8px rgba(0, 0, 0, .18);
        gap: 3px;
        padding: 5px;
        width: min(calc(100vw - 32px), max(240px, 26vw), 340px);
        max-height: calc(100vh - 80px);
        overflow-y: auto;
        overscroll-behavior: contain;
      }
      #menu .item,
      #menu .item:first-child,
      #menu .item:last-child {
        background: linear-gradient(180deg, #45423d, #312f2a);
        border: 1px solid color-mix(in srgb, var(--ts-edge) 70%, transparent);
        border-radius: 7px;
        box-shadow: inset 0 1px 0 var(--ts-highlight), 0 1px 2px var(--ts-shade);
        color: var(--ts-ink);
        font-size: 13px;
        line-height: 1.3;
        min-height: 0;
        padding: 6px 8px;
        text-shadow: 0 -1px 0 rgba(0, 0, 0, .6);
      }
      #menu .item svg,
      #menu .item img {
        height: 17px;
        width: 17px;
      }
      #menu .item:hover,
      #menu .ts-section .item:hover {
        background: linear-gradient(180deg, #524e48, #3a3732);
      }
      #menu .item:active,
      #menu .ts-section .item:active {
        background: var(--ts-bottom);
        box-shadow: inset 0 2px 4px var(--ts-shade);
        transform: translateY(1px);
      }
      #menu .ts-section {
        border-top: 1px solid var(--ts-shade);
        box-shadow: inset 0 1px 0 var(--ts-highlight);
        display: flex;
        flex-direction: column;
        gap: 3px;
        margin-top: 3px;
        padding-top: 6px;
      }
      #menu .ts-section .item { width: 100%; }
      #menu .ts-section .item:disabled { cursor: default; opacity: .5; }
      #menu .ts-section .item:disabled,
      #menu .ts-section .item:disabled:hover {
        background: var(--ts-bottom);
        box-shadow: none;
        transform: none;
      }
      #menu .ts-section .item:focus-visible { outline: 2px solid var(--outline); }
      #menu .ts-name {
        background: transparent;
        background: var(--ts-well);
        border: 1px solid var(--ts-edge);
        border-radius: 6px;
        box-shadow: inset 0 2px 3px var(--ts-shade), 0 1px 0 var(--ts-highlight);
        box-sizing: border-box;
        color: var(--ts-ink);
        font: 13px / 1.3 system-ui;
        margin: 2px 0;
        padding: 5px 8px;
        width: 100%;
      }
      #menu .ts-name:focus { outline: 2px solid var(--outline); outline-offset: -1px; }
      #menu .ts-status {
        font: 12px / 1.35 system-ui;
        color: var(--ts-ink);
        margin: 0 4px 1px;
        opacity: .75;
      }
      #menu .ts-status:empty { display: none; }
      #menu .ts-heading {
        font: 600 11px / 1.2 system-ui;
        letter-spacing: .04em;
        color: var(--ts-ink);
        margin: 4px 4px 0;
        opacity: .6;
        text-shadow: 0 1px 0 var(--ts-highlight);
        text-transform: uppercase;
      }
      #menu .ts-recent[hidden] { display: none; }
      #menu .ts-recent-row { display: flex; gap: 3px; }
      #menu .ts-recent { display: flex; flex-direction: column; gap: 3px; min-height: 0; }
      #menu .ts-recent > div {
        display: flex;
        flex-direction: column;
        gap: 3px;
        max-height: 40vh;
        overflow-y: auto;
        overscroll-behavior: contain;
      }
      #menu .ts-recent-row .ts-recent-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        display: block;
      }
      #menu .ts-recent-row .ts-recent-open {
        flex: none;
        justify-content: center;
        opacity: .7;
        padding: 6px;
        width: auto;
      }
      #ts-preview {
        background: linear-gradient(180deg, #2e2c28, #1f1d1a);
        border: 1px solid #0d0c0a;
        border-radius: 10px;
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, .1),
          0 14px 34px rgba(0, 0, 0, .32),
          0 3px 8px rgba(0, 0, 0, .18);
        box-sizing: border-box;
        color: #ece6da;
        display: flex;
        flex-direction: column;
        max-height: min(60vh, 480px);
        overflow: hidden;
        position: fixed;
        width: min(420px, 34vw);
        z-index: 2147483646;
      }
      #ts-preview > strong {
        border-bottom: 1px solid rgba(0, 0, 0, .45);
        box-shadow: 0 1px 0 rgba(255, 255, 255, .08);
        font: 600 11px / 1.2 system-ui;
        letter-spacing: .04em;
        opacity: .6;
        overflow: hidden;
        padding: 8px 12px 7px;
        text-overflow: ellipsis;
        text-transform: uppercase;
        white-space: nowrap;
      }
      #ts-preview > pre {
        font: 12px / 1.45 monospace;
        margin: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 10px 12px 14px;
        white-space: pre-wrap;
        word-break: break-word;
      }
      #ts-preview > pre:empty::before { content: 'Empty document'; font-style: italic; opacity: .5; }
    `
    document.head.append(style)

    const section = document.createElement('div')
    section.className = 'ts-section'

    const nameInput = document.createElement('input')
    nameInput.className = 'ts-name'
    nameInput.type = 'text'
    nameInput.maxLength = 100
    nameInput.placeholder = 'Document name'
    nameInput.setAttribute('aria-label', 'Document name')
    nameInput.value = syncedDocumentName
    actionsDocumentNameInput = nameInput

    const saveButton = document.createElement('button')
    saveButton.className = 'item'
    saveButton.type = 'button'
    saveButton.setAttribute('role', 'menuitem')
    saveButton.append(createMenuIcon([
      'M6 4h10l4 4v12a1 1 0 0 1 -1 1h-14a1 1 0 0 1 -1 -1v-15a1 1 0 0 1 1 -1',
      'M12 17m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
      'M9 4l0 5l6 0l0 -5',
    ]), 'Save to gist')

    // Saving is only worth offering when it would change something: unsaved
    // edits, a document that has never been named, or a pending rename.

    refreshActionsSaveButton = () => {
      const renaming = nameInput.value.trim() !== syncedDocumentName
      const saveable = documentIsDirty || !syncedDocumentName || renaming
      saveButton.disabled = !saveable
      saveButton.title = saveable ? '' : 'No changes since the last save'
      refreshUpdateButton()
    }
    nameInput.addEventListener('input', refreshActionsSaveButton)

    const settingsButton = document.createElement('button')
    settingsButton.className = 'item'
    settingsButton.type = 'button'
    settingsButton.setAttribute('role', 'menuitem')
    settingsButton.append(createMenuIcon([
      'M10.3 4.3c.4 -1.8 3 -1.8 3.4 0a1.7 1.7 0 0 0 2.6 1.1c1.5 -.9 3.3 .8 2.4 2.4a1.7 1.7 0 0 0 1 2.5c1.8 .4 1.8 3 0 3.4a1.7 1.7 0 0 0 -1 2.6c.9 1.5 -.9 3.3 -2.4 2.4a1.7 1.7 0 0 0 -2.6 1c-.4 1.8 -3 1.8 -3.4 0a1.7 1.7 0 0 0 -2.5 -1c-1.6 .9 -3.3 -.9 -2.4 -2.4a1.7 1.7 0 0 0 -1.1 -2.6c-1.8 -.4 -1.8 -3 0 -3.4a1.7 1.7 0 0 0 1.1 -2.5c-.9 -1.6 .8 -3.3 2.4 -2.4c1 .6 2.3 .1 2.5 -1.1',
      'M9 12a3 3 0 1 0 6 0a3 3 0 0 0 -6 0',
    ]), 'Sync settings')

    const updateButton = document.createElement('button')
    updateButton.className = 'item'
    updateButton.type = 'button'
    updateButton.setAttribute('role', 'menuitem')
    const updateLabel = document.createElement('span')
    updateButton.append(createMenuIcon([
      'M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4',
      'M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4',
    ]), updateLabel)
    let checkingForUpdates = false

    function refreshUpdateButton() {
      const seconds = Math.max(0, Math.ceil((nextRemotePollAt - Date.now()) / 1000))
      updateLabel.textContent = checkingForUpdates
        ? 'Checking…'
        : `Check for updates (${seconds}s)`
      updateButton.disabled = checkingForUpdates || !syncedDocumentName
      updateButton.title = documentIsDirty ? 'Newer changes will be merged into your edits' : ''
    }

    refreshActionsSaveButton()

    const status = document.createElement('p')
    status.className = 'ts-status'
    status.setAttribute('aria-live', 'polite')

    const recentDocumentsSection = document.createElement('div')
    recentDocumentsSection.className = 'ts-recent'
    recentDocumentsSection.hidden = true
    const recentHeading = document.createElement('p')
    recentHeading.className = 'ts-heading'
    recentHeading.textContent = 'Recent documents'
    const recentDocuments = document.createElement('div')
    recentDocumentsSection.append(recentHeading, recentDocuments)

    section.append(nameInput, status, saveButton, updateButton, settingsButton, recentDocumentsSection)
    menu.append(section)

    function closeMenu() {
      menu.classList.remove('visible')
    }

    // On desktop, resting the pointer on a recent document shows its text
    // beside the menu. textarea.my keeps the text in the URL hash, so the
    // preview decodes it locally without loading the page. Leaving the row
    // waits briefly so the pointer can cross the gap onto the preview, which
    // then stays open until the pointer leaves it.

    const canHover = matchMedia('(hover: hover) and (pointer: fine)')
    const PREVIEW_DELAY = 250
    const PREVIEW_HIDE_DELAY = 200
    const PREVIEW_LENGTH = 20000
    const previewTexts = new Map()
    let preview
    let previewTimer
    let previewHideTimer
    let previewAnchor

    function hidePreview() {
      clearTimeout(previewTimer)
      clearTimeout(previewHideTimer)
      previewAnchor = null
      preview?.remove()
    }

    function placePreview(anchor) {
      const margin = 12
      const menuRect = menu.getBoundingClientRect()
      const rowRect = anchor.getBoundingClientRect()
      const {width, height} = preview.getBoundingClientRect()
      const left = menuRect.left - width - 8 >= margin
        ? menuRect.left - width - 8
        : Math.min(menuRect.right + 8, innerWidth - width - margin)
      const top = Math.min(Math.max(margin, rowRect.top), innerHeight - height - margin)
      preview.style.left = `${Math.max(margin, left)}px`
      preview.style.top = `${Math.max(margin, top)}px`
    }

    async function showPreview(anchor, recentDocument) {
      let text = previewTexts.get(recentDocument.url)
      if (text === undefined) {
        try {
          text = await decodeDocumentText(new URL(recentDocument.url).hash)
        } catch {
          text = null
        }
        previewTexts.set(recentDocument.url, text)
      }
      if (previewAnchor !== anchor || text === null) return
      if (!preview) {
        preview = document.createElement('div')
        preview.id = 'ts-preview'
        preview.setAttribute('aria-hidden', 'true')
        preview.append(document.createElement('strong'), document.createElement('pre'))
        preview.addEventListener('mouseenter', () => clearTimeout(previewHideTimer))
        preview.addEventListener('mouseleave', schedulePreviewHide)
        // textarea.my closes the menu on any click outside it, which would
        // also close the preview while selecting its text.
        preview.addEventListener('click', event => event.stopPropagation())
      }
      preview.firstChild.textContent = recentDocument.name
      preview.lastChild.textContent = text.trim().slice(0, PREVIEW_LENGTH)
      preview.lastChild.scrollTop = 0
      document.body.append(preview)
      placePreview(anchor)
    }

    function schedulePreview(anchor, recentDocument) {
      if (!canHover.matches) return
      clearTimeout(previewTimer)
      clearTimeout(previewHideTimer)
      previewAnchor = anchor
      previewTimer = setTimeout(() => {
        showPreview(anchor, recentDocument).catch(hidePreview)
      }, preview?.isConnected ? 0 : PREVIEW_DELAY)
    }

    function schedulePreviewHide() {
      clearTimeout(previewHideTimer)
      previewHideTimer = setTimeout(hidePreview, PREVIEW_HIDE_DELAY)
    }

    function cancelPreview(anchor) {
      if (previewAnchor === anchor) schedulePreviewHide()
    }

    new MutationObserver(() => {
      if (!menu.classList.contains('visible')) hidePreview()
    }).observe(menu, {attributes: true, attributeFilter: ['class']})
    recentDocuments.addEventListener('scroll', hidePreview, {passive: true})

    async function loadRecentDocuments({refresh = false} = {}) {
      const response = await sendMessage({
        type: 'get-recent-gist-documents',
        refresh,
      })
      if (!response?.ok) {
        recentDocumentsSection.hidden = true
        return
      }
      const documents = response.documents.filter(candidate => (
        candidate.name.toLocaleLowerCase() !== syncedDocumentName.toLocaleLowerCase()
      ))
      hidePreview()
      recentDocuments.replaceChildren()
      for (const recentDocument of documents) {
        const row = document.createElement('div')
        row.className = 'ts-recent-row'
        const button = document.createElement('button')
        button.className = 'item ts-recent-name'
        button.type = 'button'
        button.setAttribute('role', 'menuitem')
        button.textContent = recentDocument.name
        button.title = `Switch to ${recentDocument.name}`
        const openButton = document.createElement('button')
        openButton.className = 'item ts-recent-open'
        openButton.type = 'button'
        openButton.title = `Open ${recentDocument.name} in a new tab`
        openButton.setAttribute('aria-label', openButton.title)
        openButton.append(createExternalLinkIcon())
        openButton.addEventListener('click', () => {
          closeMenu()
          open(recentDocument.url, '_blank', 'noopener')
        })
        button.addEventListener('click', async () => {
          if (documentIsDirty &&
              !confirm('This document has unsaved changes. Switch documents?')) {
            return
          }
          button.disabled = true
          status.textContent = 'Switching…'
          const selectResponse = await sendMessage({
            type: 'select-gist-document',
            documentName: recentDocument.name,
          })
          if (!selectResponse?.ok) {
            button.disabled = false
            status.textContent = selectResponse?.error || 'Unable to switch documents.'
            return
          }
          goToDocument(recentDocument.url)
        })
        row.addEventListener('mouseenter', () => schedulePreview(row, recentDocument))
        row.addEventListener('mouseleave', () => cancelPreview(row))
        row.addEventListener('click', hidePreview)
        row.append(button, openButton)
        recentDocuments.append(row)
      }
      recentDocumentsSection.hidden = documents.length === 0
    }

    function showRecentDocuments(options) {
      loadRecentDocuments(options).catch(() => {
        // The Gist may be unreachable; keep the list already shown.
      })
    }

    // Show the cached list at once, then pull newer edits from the Gist while the menu is open.

    menuButton.addEventListener('click', () => {
      refreshActionsSaveButton()
      if (menu.classList.contains('visible')) {
        showRecentDocuments()
        showRecentDocuments({refresh: true})
      }
    })
    function saveFromMenu() {
      saveCurrentDocument(saveButton, status, nameInput.value.trim()).catch(error => {
        status.textContent = error.message
      })
    }
    saveButton.addEventListener('click', saveFromMenu)
    updateButton.addEventListener('click', async () => {
      checkingForUpdates = true
      refreshUpdateButton()
      startRemotePolling()
      try {
        const result = await checkRemoteDocument()
        if (result === 'merged') status.textContent = 'Merged changes from another device.'
        else if (!result) status.textContent = 'Already up to date.'
      } catch (error) {
        status.textContent = error.message
      } finally {
        checkingForUpdates = false
        refreshUpdateButton()
      }
    })
    setInterval(() => {
      if (menu.classList.contains('visible')) refreshUpdateButton()
    }, 1000)
    const recentDocumentsTimer = setInterval(() => {
      if (extensionDetached) return clearInterval(recentDocumentsTimer)
      if (menu.classList.contains('visible')) showRecentDocuments({refresh: true})
    }, REMOTE_POLL_INTERVAL)
    extensionApi.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes.gistDocuments && menu.classList.contains('visible')) {
        showRecentDocuments()
      }
    })
    nameInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        saveFromMenu()
      }
    })
    settingsButton.addEventListener('click', () => {
      closeMenu()
      openExtensionSettings(settingsButton, error => {
        status.textContent = error.message
        menu.classList.add('visible')
      })
    })
  }

  // Shows the synced document's name in a tab hanging from the top-right corner.
  // The page is always dark, so the badge uses the menu's dark palette.

  function showDocumentNameBadge() {
    const host = document.createElement('div')
    const shadow = host.attachShadow({mode: 'closed'})
    const style = document.createElement('style')
    style.textContent = `
      :host {
        all: initial;
        position: fixed;
        right: max(16px, env(safe-area-inset-right));
        top: 0;
        z-index: 2147483647;
      }
      .badge {
        background: linear-gradient(180deg, #3a3834, #25231f);
        border: 1px solid #0d0c0a;
        border-radius: 0 0 8px 8px;
        border-top: 0;
        box-shadow: 0 2px 6px rgba(0, 0, 0, .3);
        color: #ece6da;
        display: block;
        font: 600 11px/1.2 system-ui, sans-serif;
        max-width: 40vw;
        overflow: hidden;
        padding: 5px 10px 6px;
        position: relative;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .badge[hidden] { display: none; }
      .progress {
        background: #c8b48a;
        bottom: 0;
        height: 2px;
        left: 0;
        opacity: 0;
        pointer-events: none;
        position: absolute;
        right: 0;
        transform: scaleX(0);
        transform-origin: left;
      }
      .progress[data-state="counting"] { opacity: .85; }
      .progress[data-state="saving"] {
        animation: pulse 1s ease-in-out infinite alternate;
        opacity: .85;
      }
      @keyframes pulse { to { opacity: .3; } }
    `
    documentNameBadge = document.createElement('div')
    documentNameBadge.className = 'badge'
    documentNameBadge.title = 'Synced document'
    documentNameText = document.createElement('span')
    autoSaveProgress = document.createElement('div')
    autoSaveProgress.className = 'progress'
    autoSaveProgress.setAttribute('aria-hidden', 'true')
    documentNameBadge.append(documentNameText, autoSaveProgress)
    applySyncedDocumentTitle()
    refreshAutoSaveProgress()
    shadow.append(style, documentNameBadge)
    document.documentElement.append(host)
  }

  function hideGitHubPrompt() {
    githubPrompt?.remove()
    githubPrompt = null
  }

  function showGitHubPrompt() {
    if (githubPrompt) return

    const host = document.createElement('div')
    const shadow = host.attachShadow({mode: 'closed'})
    const style = document.createElement('style')
    style.textContent = `
      :host {
        all: initial;
        bottom: max(12px, env(safe-area-inset-bottom));
        position: fixed;
        right: max(12px, env(safe-area-inset-right));
        width: min(300px, calc(100vw - 24px));
        z-index: 2147483647;
      }
      aside {
        background: #292929;
        border: 1px solid rgba(255, 255, 255, .2);
        border-radius: 10px;
        box-shadow: 0 6px 24px rgba(0, 0, 0, .18);
        color: #eee;
        font: 14px/1.4 system-ui, sans-serif;
        padding: 14px;
      }
      strong { display: block; font-size: 15px; margin-bottom: 4px; }
      p { margin: 0 0 12px; }
      div { display: flex; gap: 8px; }
      button {
        appearance: none;
        border: 0;
        border-radius: 7px;
        cursor: pointer;
        font: 600 13px/1.2 system-ui, sans-serif;
        min-height: 36px;
        padding: 8px 11px;
      }
      button:first-child { background: #0569fa; color: #fff; }
      button:last-child { background: transparent; color: #ccc; }
      button:disabled { cursor: default; opacity: .6; }
      button:focus-visible { outline: 2px solid #0569fa; outline-offset: 2px; }
    `
    const panel = document.createElement('aside')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', 'Connect GitHub')
    const heading = document.createElement('strong')
    heading.textContent = 'Connect GitHub'
    const description = document.createElement('p')
    description.textContent = 'Add a GitHub token with Gist access to sync this textarea across browsers.'
    const actions = document.createElement('div')
    const setupButton = document.createElement('button')
    setupButton.type = 'button'
    setupButton.textContent = 'Set up GitHub'
    const dismissButton = document.createElement('button')
    dismissButton.type = 'button'
    dismissButton.textContent = 'Not now'
    actions.append(setupButton, dismissButton)
    panel.append(heading, description, actions)
    shadow.append(style, panel)
    document.documentElement.append(host)
    githubPrompt = host

    setupButton.addEventListener('click', () => {
      openExtensionSettings(setupButton, error => { description.textContent = error.message })
    })
    dismissButton.addEventListener('click', hideGitHubPrompt)
  }

  function checkGitHubConnection() {
    sendMessage({type: 'get-github-connection'})
      .then(response => {
        if (response?.ok && !response.connected) showGitHubPrompt()
      })
      .catch(() => {
        // The extension may have been reloaded while this tab stayed open.
      })
  }

  function sendCurrentUrl() {
    const url = location.href
    if (!location.hash || location.hash === '#new' || url === lastSentUrl) return
    lastSentUrl = url
    sendMessage({
      type: 'save-current',
      url,
      title: syncedDocumentName || document.title,
    })
      .then(response => {
        if (!response?.ok) lastSentUrl = ''
      })
      .catch(() => {
        // The extension may have been reloaded while this tab stayed open.
        lastSentUrl = ''
      })
  }

  function scheduleSave(delay = 1500) {
    if (extensionDetached) return
    clearTimeout(timer)
    timer = setTimeout(sendCurrentUrl, delay)
  }

  addEventListener('pageshow', () => {
    loadSyncedDocumentTitle()
    scheduleSave(0)
  })
  addEventListener('hashchange', () => {
    loadSyncedDocumentTitle()
    scheduleSave(0)
  })
  addEventListener('popstate', () => {
    loadSyncedDocumentTitle()
    scheduleSave(0)
  })
  // The page's contenteditable article lets Tab move focus out of the editor.
  // Keep Tab in the document and spend it on indentation instead. execCommand
  // is the only edit that keeps the browser's native undo stack intact.
  function handleIndentKey(event) {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
    if (!documentArticle?.contains(event.target)) return
    const selection = getSelection()
    if (!selection?.rangeCount) return
    event.preventDefault()
    if (event.shiftKey) {
      outdentAtCaret(selection)
      return
    }
    document.execCommand('insertText', false, INDENT)
  }

  // Shift+Tab eats one indent worth of whitespace immediately before the caret.
  function outdentAtCaret(selection) {
    const range = selection.getRangeAt(0)
    if (!range.collapsed) return
    const node = range.startContainer
    if (node.nodeType !== Node.TEXT_NODE) return
    const before = node.textContent.slice(0, range.startOffset)
    const match = new RegExp(`(?:\t| {1,${INDENT.length}})$`).exec(before)
    if (!match) return
    const doomed = document.createRange()
    doomed.setStart(node, range.startOffset - match[0].length)
    doomed.setEnd(node, range.startOffset)
    selection.removeAllRanges()
    selection.addRange(doomed)
    document.execCommand('delete')
  }

  addEventListener('keydown', handleIndentKey, true)

  addEventListener('input', event => {
    scheduleSave()
    if (documentArticle?.contains(event.target)) setDocumentDirty(true)
    scheduleAutoSave()
  }, true)

  addEventListener('pagehide', () => {
    rememberTabLink()
    flushOnPageHide()
  })

  addEventListener('beforeunload', event => {
    if (!documentIsDirty || !syncedDocumentName) return
    event.preventDefault()
    event.returnValue = ''
  })

  // Textarea.my has a dark palette behind prefers-color-scheme. Force it on.
  // The rules need !important because this style lands before the page's own.

  function applyDarkTheme() {
    const style = document.createElement('style')
    style.textContent = `
      html {
        color-scheme: dark !important;
        background-color: #000 !important;
        --elevated: #121212 !important;
        --link: #58a6ff !important;
        --text: #fff !important;
      }
      #menu .item:hover { background-color: #353535 !important; }
      .md-code,
      .md-codeblock {
        background: #161616;
        border: 1px solid #3a3a3a;
        border-radius: 5px;
        box-decoration-break: clone;
        -webkit-box-decoration-break: clone;
        color: #e6e6e6;
        font-size: .9em;
      }
      .md-code { padding: 1px 4px; }
      .md-code[data-ts-fence] { background: none; border: 0; padding: 0; }
      .md-codeblock {
        display: inline-block;
        padding: 6px 10px;
        width: 100%;
      }
      ::highlight(ts-fence) { color: #6a6a6a; }
      ::highlight(ts-comment) { color: #7f848e; }
      ::highlight(ts-string) { color: #a5d6a7; }
      ::highlight(ts-number) { color: #f4b678; }
      ::highlight(ts-keyword) { color: #c792ea; }
      ::highlight(ts-call) { color: #82aaff; }
      ::highlight(ts-rule) { color: transparent; }
      ::highlight(ts-heading-mark) { color: transparent; }
      ::highlight(ts-incoming) { background-color: rgba(88, 166, 255, .14); color: #a8d1ff; }
      ::highlight(ts-incoming-marker) { color: #58a6ff; }
      .ts-rules {
        left: 0;
        pointer-events: none;
        position: absolute;
        top: 0;
      }
      .ts-rules > div {
        border-top: 1px solid #444;
        position: absolute;
      }
    `
    document.documentElement.append(style)
  }

  applyDarkTheme()

  // Colors code spans with CSS highlights, which leave the DOM and caret alone.
  // Earlier rules win when token patterns overlap.

  const CODE_TOKENS = [
    ['ts-fence', /^(```|~~~).*$|^`+|`+$/gm],
    ['ts-comment', /\/\/.*|#(?![{\[]).*|\/\*[\s\S]*?\*\//g],
    ['ts-string', /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g],
    ['ts-keyword', /\b(?:func|function|def|fn|let|const|var|if|else|elif|for|while|return|import|from|package|class|struct|type|interface|new|try|catch|finally|throw|async|await|go|defer|switch|case|break|continue|public|private|static|void|int|string|bool|true|false|null|nil|None|True|False|self|this|export|default|in|of|range|map|chan|select|pub|use|mut|impl|match|enum)\b/g],
    ['ts-number', /\b\d+(?:\.\d+)?\b/g],
    ['ts-call', /\b[A-Za-z_]\w*(?=\s*\()/g],
  ]

  // A line of three or more hyphens becomes a horizontal rule. The hyphens stay
  // in the text but turn transparent, and a line is drawn over them in a layer
  // outside the editor.

  const RULE_LINE = /^[ \t]*-{3,}[ \t]*$/gm
  let ruleLayer
  let ruleFrame

  function scheduleRules() {
    cancelAnimationFrame(ruleFrame)
    ruleFrame = requestAnimationFrame(renderRules)
  }

  function renderRules() {
    if (!documentArticle) return
    if (!ruleLayer) {
      ruleLayer = document.createElement('div')
      ruleLayer.className = 'ts-rules noprint'
      document.body.append(ruleLayer)
    }
    const ranges = []
    const walker = document.createTreeWalker(documentArticle, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (node.parentElement.closest('.md-code, .md-codeblock')) continue
      for (const match of node.data.matchAll(RULE_LINE)) {
        const range = new Range()
        range.setStart(node, match.index)
        range.setEnd(node, match.index + match[0].length)
        ranges.push(range)
      }
    }
    if (globalThis.CSS?.highlights) CSS.highlights.set('ts-rule', new Highlight(...ranges))

    const box = documentArticle.getBoundingClientRect()
    const styles = getComputedStyle(documentArticle)
    const left = box.left + scrollX + parseFloat(styles.paddingLeft)
    const width = box.width - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight)
    ruleLayer.replaceChildren(...ranges.map(range => {
      const rect = range.getBoundingClientRect()
      const line = document.createElement('div')
      line.style.cssText = `top:${rect.top + scrollY + rect.height / 2}px;left:${left}px;width:${width}px`
      return line
    }))
  }

  // Heading marks (# through ######) turn transparent, and the heading shifts
  // left by their width so the title starts at the margin. The heading under
  // the caret keeps its marks visible so they can be edited.

  const HEADING_MARK = /^#{1,6}[ \t]/
  const HEADING_LEVELS = [1, 2, 3, 4, 5, 6]
  let headingStyle

  function hideHeadingMarks() {
    if (!globalThis.CSS?.highlights || !documentArticle) return
    if (!headingStyle) {
      headingStyle = document.createElement('style')
      document.documentElement.append(headingStyle)
    }
    const caret = getSelection()?.anchorNode
    const ranges = []
    const widths = {}
    for (const level of HEADING_LEVELS) {
      for (const heading of documentArticle.querySelectorAll(`.md-h${level}`)) {
        const node = heading.firstChild
        const match = node?.nodeType === Node.TEXT_NODE && HEADING_MARK.exec(node.data)
        const editing = !match || heading.contains(caret)
        heading.toggleAttribute('data-ts-mark', !editing)
        if (editing) continue
        const range = new Range()
        range.setStart(node, 0)
        range.setEnd(node, match[0].length)
        ranges.push(range)
        widths[level] ??= range.getBoundingClientRect().width
      }
    }
    CSS.highlights.set('ts-heading-mark', new Highlight(...ranges))
    headingStyle.textContent = Object.entries(widths)
      .map(([level, width]) => `.md-h${level}[data-ts-mark] { margin-left: -${width}px; }`)
      .join('\n')
  }

  // Tints text merged in from another device, between its <<< and >>> lines.

  function highlightIncoming() {
    if (!globalThis.CSS?.highlights || !documentArticle) return
    const {blocks, markers} = findIncomingBlocks(documentArticle.textContent)
    const nodes = []
    const starts = []
    if (blocks.length) {
      let offset = 0
      const walker = document.createTreeWalker(documentArticle, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        nodes.push(walker.currentNode)
        starts.push(offset)
        offset += walker.currentNode.length
      }
    }
    const point = offset => {
      let low = 0
      let high = nodes.length - 1
      while (low < high) {
        const middle = (low + high + 1) >> 1
        if (starts[middle] <= offset) low = middle
        else high = middle - 1
      }
      return [nodes[low], Math.min(offset - starts[low], nodes[low].length)]
    }
    const toRanges = spans => spans.map(([start, end]) => {
      const range = new Range()
      range.setStart(...point(start))
      range.setEnd(...point(end))
      return range
    })
    const incoming = new Highlight(...toRanges(blocks))
    incoming.priority = 1
    const marker = new Highlight(...toRanges(markers))
    marker.priority = 2
    CSS.highlights.set('ts-incoming', incoming)
    CSS.highlights.set('ts-incoming-marker', marker)
  }

  function highlightCode() {
    if (!globalThis.CSS?.highlights || !documentArticle) return
    const ranges = Object.fromEntries(CODE_TOKENS.map(([name]) => [name, []]))
    for (const span of documentArticle.querySelectorAll('.md-code, .md-codeblock')) {

      // A one-line ```code``` parses as `` + `code` + ``, so drop the box on the empty pairs.

      span.toggleAttribute('data-ts-fence', span.classList.contains('md-code') && span.textContent === '``')
      const node = span.firstChild
      if (span.childNodes.length !== 1 || node.nodeType !== Node.TEXT_NODE) continue
      const text = node.data
      const taken = new Uint8Array(text.length)
      for (const [name, pattern] of CODE_TOKENS) {
        for (const match of text.matchAll(pattern)) {
          const start = match.index
          const end = start + match[0].length
          if (start === end || taken.subarray(start, end).some(Boolean)) continue
          taken.fill(1, start, end)
          const range = new Range()
          range.setStart(node, start)
          range.setEnd(node, end)
          ranges[name].push(range)
        }
      }
    }
    for (const [name, list] of Object.entries(ranges)) {
      CSS.highlights.set(name, new Highlight(...list))
    }
  }

  addEventListener('DOMContentLoaded', () => {
    showActionsMenu()
    showDocumentNameBadge()
    loadMenuSettings()
    loadSyncedDocumentTitle().then(reconnectDocument).catch(() => {
      // The extension may have been reloaded, or the Gist is unreachable.
    })
    new MutationObserver(applySyncedDocumentTitle).observe(document.head, {
      childList: true,
      characterData: true,
      subtree: true,
    })
    documentArticle = document.querySelector('article')
    if (documentArticle) {
      highlightCode()
      highlightIncoming()
      hideHeadingMarks()
      scheduleRules()
      addEventListener('resize', scheduleRules)
      document.addEventListener('selectionchange', hideHeadingMarks)
      new MutationObserver(() => {
        highlightCode()
        highlightIncoming()
        hideHeadingMarks()
        scheduleRules()
        scheduleSave()
        scheduleAutoSave()
      }).observe(documentArticle, {
        attributes: true,
        attributeFilter: ['style'],
        childList: true,
        characterData: true,
        subtree: true,
      })
    }
    checkGitHubConnection()
    scheduleSave(0)
    startRemotePolling()
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushAutoSave()
      else pollRemoteDocumentQuietly()
    })
  })

  extensionApi.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' &&
        [...Object.keys(HIDDEN_MENU_ITEMS), MENU_SIZE_KEY].some(key => key in changes)) {
      loadMenuSettings()
    }
    if (areaName === 'local' && changes.githubCredentials?.newValue) {
      hideGitHubPrompt()
    }
    if (areaName === 'local' && changes.gistDocuments?.newValue) {
      loadSyncedDocumentTitle()
    }
    const savedDocument = changes.gistLastSavedDocument?.newValue
    if (areaName === 'local' && savedDocument?.url === location.href &&
        savedDocument.name === syncedDocumentName) {
      setDocumentDirty(false)
    }
  })
})()
