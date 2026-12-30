// Base: TakashiYoshinaga/8thwall-template (MIT) + 8thwall/web examples/threejs/flyer VideoTexture pattern.
// Asset prefix allows running identically from ar_clean/index.html ('../') or root ar.html ('').
const ASSET_PREFIX = window.AR_ASSET_PREFIX !== undefined ? window.AR_ASSET_PREFIX : '../'
const TARGETS_BUNDLE = `${ASSET_PREFIX}data/page_targets.json`

;(function () {
  const statusEl = document.getElementById('status')
  const canvas = document.getElementById('canvas')
  const controlsEl = document.getElementById('controls')
  const chipsEl = document.getElementById('chips')
  const muteBtn = document.getElementById('mute-btn')
  const pauseBtn = document.getElementById('pause-btn')

  const pageMap = new Map() // target_name -> {page, group, slots}
  let video = null
  let texture = null
  let videoObj = null
  let activePage = null
  let activeClipId = null
  let activeAspect = 1.5
  let isMuted = true

  function showError(error) {
    const message = error && error.message ? error.message : String(error)
    console.error(error)
    statusEl.textContent = `Error: ${message}`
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
      btn.addEventListener('click', () => activateTile(entry, tile, true))
      chipsEl.appendChild(btn)
    })
  }

  function activateTile(entry, tile, unmute) {
    if (!video || !videoObj) return
    activePage = entry.page.target_name
    activeClipId = tile.clip_id

    const sw = entry.sw || 1
    const sh = entry.sh || (1 / (entry.page.tracked_aspect || 1.3333))
    const lx = ((tile.tx + tile.tw / 2) - 0.5) * sw
    const ly = (0.5 - (tile.ty + tile.th / 2)) * sh
    const lw = tile.tw * sw
    const lh = tile.th * sh
    activeAspect = lw / Math.max(1e-5, lh)

    entry.group.add(videoObj)
    videoObj.position.set(lx, ly, 0.002)
    videoObj.scale.set(lw, lh, 1)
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

    controlsEl.classList.add('show')
    renderChips(entry)
    statusEl.textContent = `Page ${entry.page.page_num} • Clip ${tile.badge_num}`
  }

  function updateTarget(detail, isFound) {
    const entry = pageMap.get(detail.name)
    if (!entry) return

    const {position, rotation, scale = 1, scaledWidth = 1, scaledHeight = 1} = detail
    entry.sw = scaledWidth
    entry.sh = scaledHeight
    entry.group.position.copy(position)
    entry.group.quaternion.copy(rotation)
    entry.group.scale.setScalar(scale)
    entry.group.visible = true

    if (isFound) {
      activateTile(entry, entry.page.tiles[0], false)
    } else if (activePage === detail.name && activeClipId) {
      const tile = entry.page.tiles.find((t) => t.clip_id === activeClipId)
      if (tile && videoObj) {
        const lx = ((tile.tx + tile.tw / 2) - 0.5) * scaledWidth
        const ly = (0.5 - (tile.ty + tile.th / 2)) * scaledHeight
        const lw = tile.tw * scaledWidth
        const lh = tile.th * scaledHeight
        videoObj.position.set(lx, ly, 0.002)
        videoObj.scale.set(lw, lh, 1)
      }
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
    }
  }

  muteBtn.addEventListener('click', () => {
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

  pauseBtn.addEventListener('click', () => {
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
        const {scene} = XR8.Threejs.xrScene()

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

        pagesData.forEach((page) => {
          const group = new THREE.Group()
          group.visible = false
          scene.add(group)
          pageMap.set(page.target_name, {page, group, sw: 1, sh: 0.75})
        })
      },

      onCameraStatusChange: ({status, reason}) => {
        if (status === 'requesting') {
          statusEl.textContent = 'Please allow camera access...'
        } else if (status === 'hasVideo') {
          statusEl.textContent = 'Loading 22 page targets...'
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
          process: () => {
            statusEl.textContent = 'Point at any photo page...'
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

      const imageTargetData = bundle.imageTargetData.map((t) => ({
        ...t,
        imagePath: `${ASSET_PREFIX}${t.imagePath}`,
      }))

      XR8.XrController.configure({
        disableWorldTracking: true,
        imageTargetData,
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
    } catch (error) {
      showError(error)
    }
  }

  window.XR8 ? onXrLoaded() : window.addEventListener('xrloaded', onXrLoaded, {once: true})
})()
