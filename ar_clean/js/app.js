// Base: TakashiYoshinaga/8thwall-template (MIT) + 8thwall/web examples/threejs/flyer VideoTexture pattern.
// Asset prefix allows running identically from ar_clean/index.html ('../') or root ar.html ('').
const ASSET_PREFIX = window.AR_ASSET_PREFIX !== undefined ? window.AR_ASSET_PREFIX : '../'
const TARGETS_BUNDLE = `${ASSET_PREFIX}data/page_targets.json`
const IS_DEBUG = new URLSearchParams(window.location.search).get('debug') === '1'
const IS_ANDROID = /Android/i.test(navigator.userAgent)
const BATCH_INTERVAL_MS = 1400

;(function () {
  const statusEl = document.getElementById('status')
  const debugEl = document.getElementById('debug-line')
  const canvas = document.getElementById('canvas')
  const controlsEl = document.getElementById('controls')
  const chipsEl = document.getElementById('chips')
  const muteBtn = document.getElementById('mute-btn')
  const pauseBtn = document.getElementById('pause-btn')
  const openBtn = document.getElementById('open-btn')

  if (IS_DEBUG && debugEl) debugEl.classList.add('show')

  const pageMap = new Map() // target_name -> {page, group, targetBox, slots: [], sw, sh, lastScale}
  let video = null
  let texture = null
  let videoObj = null
  let cameraRef = null
  let raycaster = null
  let activePage = null
  let activeClipId = null
  let activeAspect = 1.5
  let isMuted = true

  // 3 preloaded batches of <= 10 targets (8th Wall disableWorldTracking: true cap is 10 active targets)
  let batches = []
  let batchIdx = 0
  let batchTimer = null
  let lastScanCount = 0

  function setDebug(text) {
    if (IS_DEBUG && debugEl) debugEl.textContent = text
  }

  function showError(error) {
    const message = error && error.message ? error.message : String(error)
    console.error(error)
    statusEl.textContent = `Error: ${message}`
  }

  function ytUrlForDevice(rawUrl) {
    if (!rawUrl) return ''
    const m = rawUrl.match(/youtu\.be\/([A-Za-z0-9_-]{6,})/) || rawUrl.match(/[?&]v=([A-Za-z0-9_-]{6,})/)
    if (m && IS_ANDROID) {
      const fb = encodeURIComponent(`https://youtu.be/${m[1]}`)
      return `intent://youtu.be/${m[1]}#Intent;scheme=https;package=com.google.android.youtube;S.browser_fallback_url=${fb};end`
    }
    return rawUrl
  }

  function updateUVCrop() {
    if (!texture || !video || !video.videoWidth || !video.videoHeight || !activeAspect) return
    const va = video.videoWidth / video.videoHeight
    const rx = va > activeAspect ? activeAspect / va : 1
    const ry = va > activeAspect ? 1 : va / activeAspect
    texture.repeat.set(rx, ry)
    texture.offset.set((1 - rx) / 2, (1 - ry) / 2)
    texture.needsUpdate = true
  }

  function makeWireRect(color, z) {
    const pts = [
      new THREE.Vector3(-0.5, -0.5, z),
      new THREE.Vector3( 0.5, -0.5, z),
      new THREE.Vector3( 0.5,  0.5, z),
      new THREE.Vector3(-0.5,  0.5, z),
    ]
    const geom = new THREE.BufferGeometry().setFromPoints(pts)
    const mat = new THREE.LineBasicMaterial({color})
    return new THREE.LineLoop(geom, mat)
  }

  function renderChips(entry) {
    chipsEl.innerHTML = ''
    if (!entry || entry.page.tiles.length < 2) {
      chipsEl.classList.remove('show')
      return
    }
    chipsEl.classList.add('show')
    entry.page.tiles.forEach((tile) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ar-btn' + (tile.clip_id === activeClipId ? ' active' : '')
      btn.textContent = `▶ ${tile.badge_num}`
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        activateTile(entry, tile, true)
      })
      chipsEl.appendChild(btn)
    })
  }

  // Planar target coordinate math (verified directly against external/xr/xr-tracking.js):
  //   detail.scaledWidth  = isRotated ? 1 : width/height   (constant 1.0 for A4 landscape)
  //   detail.scaledHeight = isRotated ? width/height : 1   (constant 0.75 for 4:3 crop)
  //   detail.scale        = Math.max(widthInMeters, heightInMeters)
  // Placing entry.group.scale = detail.scale and children in [-scaledWidth/2..+scaledWidth/2] x
  // [-scaledHeight/2..+scaledHeight/2] is single-scaled (world size = scaledDim * detail.scale).
  function computeSlotTransform(tile, sw, sh) {
    const cx = tile.tx + tile.tw / 2
    const cy = tile.ty + tile.th / 2
    return {
      posX: (cx - 0.5) * sw,
      posY: (0.5 - cy) * sh, // +Y points UP toward top of page
      meshW: tile.tw * sw,
      meshH: tile.th * sh,
    }
  }

  function layoutEntrySlots(entry, sw, sh) {
    entry.sw = sw
    entry.sh = sh
    if (entry.targetBox) {
      entry.targetBox.scale.set(sw, sh, 1)
      entry.targetBox.visible = IS_DEBUG
    }
    entry.slots.forEach((slot) => {
      const tf = computeSlotTransform(slot.tile, sw, sh)
      slot.holder.position.set(tf.posX, tf.posY, 0.001)
      slot.holder.scale.set(tf.meshW, tf.meshH, 1)
      slot.tf = tf
      if (slot.wire) slot.wire.visible = IS_DEBUG
    })
  }

  function updateOpenButton(tile) {
    if (!openBtn) return
    if (tile.is_360 && tile.youtube_url) {
      openBtn.href = ytUrlForDevice(tile.youtube_url)
      openBtn.target = IS_ANDROID ? '_self' : '_blank'
      openBtn.rel = 'noopener'
      openBtn.textContent = 'Open 360° ↗'
    } else if (tile.youtube_url) {
      openBtn.href = ytUrlForDevice(tile.youtube_url)
      openBtn.target = IS_ANDROID ? '_self' : '_blank'
      openBtn.rel = 'noopener'
      openBtn.textContent = 'Full Video ↗'
    } else {
      openBtn.href = `${ASSET_PREFIX}${tile.full_page_url}`
      openBtn.removeAttribute('target')
      openBtn.textContent = 'Fullscreen →'
    }
  }

  function activateTile(entry, tile, unmute) {
    if (!video || !videoObj) return
    activePage = entry.page.target_name
    activeClipId = tile.clip_id

    const sw = entry.sw || 1
    const sh = entry.sh || (1 / (entry.page.tracked_aspect || 1.3333))
    const tf = computeSlotTransform(tile, sw, sh)
    activeAspect = tf.meshW / Math.max(1e-5, tf.meshH)

    entry.group.add(videoObj)
    videoObj.position.set(tf.posX, tf.posY, 0.002)
    videoObj.scale.set(tf.meshW, tf.meshH, 1)
    videoObj.visible = true

    const src = `${ASSET_PREFIX}${tile.ar_video_url}`
    if (video.getAttribute('src') !== src) {
      video.pause()
      video.setAttribute('src', src)
      video.load()
    } else {
      updateUVCrop()
    }

    if (unmute) {
      isMuted = false
      video.muted = false
      muteBtn.textContent = 'Mute'
      muteBtn.classList.remove('active')
    }
    pauseBtn.textContent = 'Pause'
    video.play().catch(() => {})

    updateOpenButton(tile)
    controlsEl.classList.add('show')
    renderChips(entry)
    statusEl.textContent = `Page ${entry.page.page_num} • Clip ${tile.badge_num}`
  }

  function pauseBatchCycler() {
    if (batchTimer) {
      clearInterval(batchTimer)
      batchTimer = null
    }
  }

  function startBatchCycler() {
    if (batchTimer || batches.length <= 1) return
    batchTimer = setInterval(() => {
      if (activePage !== null) return
      batchIdx = (batchIdx + 1) % batches.length
      try {
        XR8.XrController.configure({imageTargetData: batches[batchIdx]})
        if (IS_DEBUG) {
          setDebug(`scan=${lastScanCount} batch=${batchIdx + 1}/${batches.length} (${batches[batchIdx].map(t => t.name.slice(5)).join(',')})`)
        }
      } catch (err) {
        console.warn('Batch swap failed:', err)
      }
    }, BATCH_INTERVAL_MS)
  }

  function updateTarget(detail, isFound) {
    const entry = pageMap.get(detail.name)
    if (!entry) return

    const {position, rotation, scale = 1, scaledWidth = 1, scaledHeight = 0.75} = detail
    entry.group.position.copy(position)
    entry.group.quaternion.copy(rotation)
    entry.group.scale.setScalar(scale)
    entry.group.visible = true
    entry.lastScale = scale
    layoutEntrySlots(entry, scaledWidth, scaledHeight)

    if (isFound) {
      pauseBatchCycler()
      activateTile(entry, entry.page.tiles[0], false)
    } else if (activePage === detail.name && activeClipId) {
      const tile = entry.page.tiles.find((t) => t.clip_id === activeClipId)
      if (tile && videoObj) {
        const tf = computeSlotTransform(tile, scaledWidth, scaledHeight)
        videoObj.position.set(tf.posX, tf.posY, 0.002)
        videoObj.scale.set(tf.meshW, tf.meshH, 1)
      }
    }

    if (IS_DEBUG && entry.slots.length > 0) {
      const s0 = entry.slots[0].tf
      setDebug(
        `${detail.name} | sw=${scaledWidth.toFixed(3)} sh=${scaledHeight.toFixed(3)} scale=${scale.toFixed(3)} | scan=${lastScanCount} b=${batchIdx + 1}/${batches.length}\n` +
        `slot0=(x=${s0.posX.toFixed(3)}, y=${s0.posY.toFixed(3)}, w=${s0.meshW.toFixed(3)}, h=${s0.meshH.toFixed(3)})`
      )
    }
  }

  function hideTarget(detail) {
    const entry = pageMap.get(detail.name)
    if (!entry) return
    entry.group.visible = false
    if (activePage === detail.name) {
      if (video) video.pause()
      if (videoObj) videoObj.visible = false
      activePage = null
      activeClipId = null
      controlsEl.classList.remove('show')
      chipsEl.classList.remove('show')
      statusEl.textContent = 'Point at any photo page...'
      startBatchCycler()
    }
  }

  function handleCanvasTap(ev) {
    if (!cameraRef || !raycaster || !activePage) return
    const entry = pageMap.get(activePage)
    if (!entry || !entry.group.visible) return

    const rect = canvas.getBoundingClientRect()
    const cx = ev.clientX - rect.left
    const cy = ev.clientY - rect.top
    const ndc = new THREE.Vector2((cx / rect.width) * 2 - 1, -(cy / rect.height) * 2 + 1)

    // 1. Three.js Raycaster against visible slot hit planes
    raycaster.setFromCamera(ndc, cameraRef)
    const hitPlanes = entry.slots.map((s) => s.hitPlane)
    const hits = raycaster.intersectObjects(hitPlanes, false)
    if (hits.length > 0) {
      const slot = entry.slots.find((s) => s.hitPlane === hits[0].object)
      if (slot) {
        if (slot.tile.clip_id === activeClipId) {
          if (video.paused) { video.play().catch(() => {}); pauseBtn.textContent = 'Pause' }
          else { video.pause(); pauseBtn.textContent = 'Play' }
        } else {
          activateTile(entry, slot.tile, true)
        }
        return
      }
    }

    // 2. 2D projected bounding-box fallback for generous mobile touch targets
    const v = new THREE.Vector3()
    for (const slot of entry.slots) {
      const corners = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]].map(([x, y]) => {
        v.set(x, y, 0)
        slot.holder.localToWorld(v)
        v.project(cameraRef)
        return [(v.x * 0.5 + 0.5) * rect.width, (-v.y * 0.5 + 0.5) * rect.height]
      })
      const xs = corners.map((p) => p[0])
      const ys = corners.map((p) => p[1])
      if (cx >= Math.min(...xs) - 8 && cx <= Math.max(...xs) + 8 && cy >= Math.min(...ys) - 8 && cy <= Math.max(...ys) + 8) {
        if (slot.tile.clip_id === activeClipId) {
          if (video.paused) { video.play().catch(() => {}); pauseBtn.textContent = 'Pause' }
          else { video.pause(); pauseBtn.textContent = 'Play' }
        } else {
          activateTile(entry, slot.tile, true)
        }
        return
      }
    }
  }

  muteBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!video) return
    isMuted = !isMuted
    video.muted = isMuted
    muteBtn.textContent = isMuted ? 'Unmute' : 'Mute'
    muteBtn.classList.toggle('active', isMuted)
    if (!isMuted && video.paused) {
      video.play().catch(() => {})
      pauseBtn.textContent = 'Pause'
    }
  })

  pauseBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!video) return
    if (video.paused) {
      video.play().catch(() => {})
      pauseBtn.textContent = 'Pause'
    } else {
      video.pause()
      pauseBtn.textContent = 'Play'
    }
  })

  function syncCanvasSize() {
    const width = window.innerWidth
    const height = window.innerHeight

    if (canvas.width === width && canvas.height === height) return

    canvas.width = width
    canvas.height = height
  }

  const fullWindowCanvasModule = {
    name: 'full-window-canvas',
    onAttach: () => {
      syncCanvasSize()
      window.addEventListener('resize', syncCanvasSize)
      window.visualViewport?.addEventListener('resize', syncCanvasSize)
    },
    onDeviceOrientationChange: () => {
      window.requestAnimationFrame(syncCanvasSize)
    },
    onDetach: () => {
      window.removeEventListener('resize', syncCanvasSize)
      window.visualViewport?.removeEventListener('resize', syncCanvasSize)
    },
  }

  function createImageTrackingModule(pagesData) {
    return {
      name: 'photobook-page-tracking',
      onStart: () => {
        const {scene, camera} = XR8.Threejs.xrScene()
        cameraRef = camera
        raycaster = new THREE.Raycaster()

        // Standard 8thwall/web examples/threejs/flyer VideoTexture pattern
        video = document.createElement('video')
        video.setAttribute('preload', 'auto')
        video.setAttribute('loop', '')
        video.setAttribute('muted', '')
        video.setAttribute('playsinline', '')
        video.setAttribute('webkit-playsinline', '')
        video.muted = true
        video.addEventListener('loadedmetadata', updateUVCrop)

        texture = new THREE.VideoTexture(video)
        texture.minFilter = THREE.LinearFilter
        texture.magFilter = THREE.LinearFilter
        texture.crossOrigin = 'anonymous'

        videoObj = new THREE.Mesh(
          new THREE.PlaneGeometry(1, 1),
          new THREE.MeshBasicMaterial({map: texture})
        )
        videoObj.visible = false

        const hitGeom = new THREE.PlaneGeometry(1, 1)
        const hitMat = new THREE.MeshBasicMaterial({transparent: true, opacity: 0, depthWrite: false})

        pagesData.forEach((page) => {
          const group = new THREE.Group()
          group.visible = false
          const targetBox = makeWireRect(0x00ff66, 0.002)
          targetBox.visible = false
          group.add(targetBox)
          scene.add(group)

          const slots = page.tiles.map((tile) => {
            const holder = new THREE.Group()
            const hitPlane = new THREE.Mesh(hitGeom, hitMat)
            const wire = makeWireRect(0xffdd00, 0.003)
            wire.visible = false
            holder.add(hitPlane)
            holder.add(wire)
            group.add(holder)
            return {tile, holder, hitPlane, wire, tf: null}
          })

          pageMap.set(page.target_name, {page, group, targetBox, slots, sw: 1, sh: 0.75, lastScale: 1})
        })

        // Sync XR camera projection matrix cleanly
        XR8.XrController.updateCameraProjectionMatrix({
          origin: camera.position,
          facing: camera.quaternion,
        })
        canvas.addEventListener('click', handleCanvasTap)
      },

      onCameraStatusChange: ({status, reason}) => {
        if (status === 'requesting') {
          statusEl.textContent = 'Please allow camera access...'
        } else if (status === 'hasVideo') {
          statusEl.textContent = 'Loading page targets...'
        } else if (status === 'failed') {
          const message = reason === 'DENY_CAMERA'
            ? 'Camera access was denied'
            : reason === 'NO_CAMERA'
              ? 'No usable camera was found'
              : `Failed to start the camera (${reason || 'UNKNOWN'})`
          showError(message)
        }
      },

      onException: showError,

      listeners: [
        {
          event: 'reality.imagescanning',
          process: ({detail}) => {
            const n = detail && Array.isArray(detail.imageTargets) ? detail.imageTargets.length : 0
            lastScanCount = n
            console.log(`[XR] imagescanning: ${n} active targets (batch ${batchIdx + 1}/${batches.length})`)
            if (activePage === null) {
              statusEl.textContent = 'Point at any photo page...'
            }
            if (IS_DEBUG && activePage === null) {
              setDebug(`scan=${n} batch=${batchIdx + 1}/${batches.length} (${(batches[batchIdx] || []).map(t => t.name.slice(5)).join(',')})`)
            }
          },
        },
        {
          event: 'reality.imagefound',
          process: ({detail}) => updateTarget(detail, true),
        },
        {
          event: 'reality.imageupdated',
          process: ({detail}) => updateTarget(detail, false),
        },
        {
          event: 'reality.imagelost',
          process: ({detail}) => hideTarget(detail),
        },
      ],
    }
  }

  async function onXrLoaded() {
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('Open this page over HTTPS or on localhost to use the camera')
      }

      const res = await fetch(TARGETS_BUNDLE)
      if (!res.ok) throw new Error(`Failed to fetch ${TARGETS_BUNDLE} (HTTP ${res.status})`)
      const bundle = await res.json()

      const allTargets = bundle.imageTargetData.map((t) => ({
        ...t,
        imagePath: `${ASSET_PREFIX}${t.imagePath}`,
      }))

      // 3 overlapping batches of <= 10 targets covering all 22 pages cleanly
      batches = [
        allTargets.slice(0, 10),
        allTargets.slice(10, 20),
        allTargets.slice(Math.max(0, allTargets.length - 10)),
      ].filter((b) => b.length > 0)

      XR8.XrController.configure({
        disableWorldTracking: true,
        imageTargetData: batches[0],
      })

      XR8.addCameraPipelineModules([
        fullWindowCanvasModule,
        XR8.GlTextureRenderer.pipelineModule(),
        XR8.Threejs.pipelineModule(),
        XR8.XrController.pipelineModule(),
        createImageTrackingModule(bundle.pages),
      ])

      statusEl.textContent = 'Starting the camera...'
      syncCanvasSize()
      XR8.run({
        canvas,
        allowedDevices: XR8.XrConfig.device().ANY,
      })
      startBatchCycler()
    } catch (error) {
      showError(error)
    }
  }

  window.XR8 ? onXrLoaded() : window.addEventListener('xrloaded', onXrLoaded, {once: true})
})()
