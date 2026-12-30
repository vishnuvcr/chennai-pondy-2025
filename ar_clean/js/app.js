// Page-Scoped Single-Target 8th Wall AR (TakashiYoshinaga/8thwall-template + 8thwall/web flyer math)
// Loads STRICTLY 1 target JSON per URL (?p=<page_num>) — zero batch cycling, zero target-cap drops.
const ASSET_PREFIX = window.AR_ASSET_PREFIX !== undefined ? window.AR_ASSET_PREFIX : '../'
const TARGETS_BUNDLE = `${ASSET_PREFIX}data/page_targets.json`
const PARAMS = new URLSearchParams(window.location.search)
const IS_DEBUG = PARAMS.get('debug') === '1'
const IS_ANDROID = /Android/i.test(navigator.userAgent)

;(function () {
  const statusEl = document.getElementById('status')
  const debugEl = document.getElementById('debug-line')
  const loadingEl = document.getElementById('loading-pill')
  const canvas = document.getElementById('canvas')
  const controlsEl = document.getElementById('controls')
  const chipsEl = document.getElementById('chips')
  const muteBtn = document.getElementById('mute-btn')
  const pauseBtn = document.getElementById('pause-btn')
  const openBtn = document.getElementById('open-btn')
  const prevBtn = document.getElementById('prev-btn')
  const nextBtn = document.getElementById('next-btn')
  const pageLabelBtn = document.getElementById('page-label-btn')
  const pageMenu = document.getElementById('page-menu')

  if (IS_DEBUG && debugEl) debugEl.classList.add('show')

  let pageInfo = null
  let pageGroup = null
  let targetBox = null
  let slots = []         // [{tile, holder, hitPlane, wire, posX, posY, planeW, planeH, aspect}]
  let baseW = 1.0
  let baseH = 0.75
  let slotsSized = false
  let lastScale = 1.0
  let scanCount = 0
  let trackStatus = 'init'

  let video = null
  let texture = null
  let videoObj = null
  let cameraRef = null
  let raycaster = null
  let activeClipId = null
  let activeAspect = 1.5
  let isMuted = true
  let lostTimer = null
  let rvfcHandle = null
  const arBlobCache = new Map()
  const prefetching = new Set()

  function pageHref(pnum) {
    return `${window.location.pathname}?p=${pnum}${IS_DEBUG ? '&debug=1' : ''}`
  }

  function setDebug() {
    if (!IS_DEBUG || !debugEl || !pageInfo) return
    debugEl.textContent = `Page ${pageInfo.page_num} | scanning: ${scanCount} | ${trackStatus} | ${baseW.toFixed(3)}x${baseH.toFixed(3)} | scale=${lastScale.toFixed(3)}`
  }

  function showError(error) {
    const message = error && error.message ? error.message : String(error)
    console.error(error)
    statusEl.textContent = `Error: ${message}`
    trackStatus = 'error'
    setDebug()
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

  function prefetchClip(url) {
    if (!url || arBlobCache.has(url) || prefetching.has(url)) return
    prefetching.add(url)
    fetch(url)
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => { if (b) arBlobCache.set(url, URL.createObjectURL(b)) })
      .catch(() => {})
      .finally(() => prefetching.delete(url))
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
    return new THREE.LineLoop(geom, new THREE.LineBasicMaterial({color}))
  }

  // Size child slots ONCE in xrimagescanning base units (zero double-scaling!)
  function sizeSlotsOnce(bw, bh) {
    baseW = bw
    baseH = bh
    if (targetBox) {
      targetBox.scale.set(baseW, baseH, 1)
      targetBox.visible = IS_DEBUG
    }
    slots.forEach((slot) => {
      const t = slot.tile
      slot.planeW = t.tw * baseW * 1.015
      slot.planeH = t.th * baseH * 1.015
      slot.posX = ((t.tx + t.tw / 2) - 0.5) * baseW
      slot.posY = (0.5 - (t.ty + t.th / 2)) * baseH
      slot.aspect = (t.tw * baseW) / Math.max(1e-5, t.th * baseH)
      slot.holder.position.set(slot.posX, slot.posY, 0.001)
      slot.holder.scale.set(slot.planeW, slot.planeH, 1)
      if (slot.wire) slot.wire.visible = IS_DEBUG
    })
    slotsSized = true
    setDebug()
  }

  function revealWhenFrameReady() {
    if (rvfcHandle && typeof video.cancelVideoFrameCallback === 'function') {
      video.cancelVideoFrameCallback(rvfcHandle)
      rvfcHandle = null
    }
    const reveal = () => {
      if (!activeClipId || !videoObj) return
      if (loadingEl) loadingEl.classList.remove('show')
      updateUVCrop()
      videoObj.visible = true
    }
    if (video.readyState >= 3 && !video.paused) {
      reveal()
    } else if (typeof video.requestVideoFrameCallback === 'function') {
      rvfcHandle = video.requestVideoFrameCallback(() => {
        rvfcHandle = null
        reveal()
      })
    } else {
      video.addEventListener('playing', reveal, {once: true})
    }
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

  function renderChips() {
    chipsEl.innerHTML = ''
    if (!slots || slots.length < 2) {
      chipsEl.classList.remove('show')
      return
    }
    chipsEl.classList.add('show')
    slots.forEach((slot) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ar-btn' + (slot.tile.clip_id === activeClipId ? ' active' : '')
      btn.textContent = `▶ ${slot.tile.badge_num}`
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        activateSlot(slot, true)
      })
      chipsEl.appendChild(btn)
    })
  }

  function activateSlot(slot, unmute) {
    if (!video || !videoObj || !pageGroup || !slot) return
    const tile = slot.tile
    activeClipId = tile.clip_id
    activeAspect = slot.aspect

    // Attach single shared VideoTexture mesh cleanly to this slot's exact transform
    pageGroup.add(videoObj)
    videoObj.position.set(slot.posX, slot.posY, 0.002)
    videoObj.scale.set(slot.planeW, slot.planeH, 1)
    videoObj.visible = false
    if (loadingEl) loadingEl.classList.add('show')

    const rawUrl = `${ASSET_PREFIX}${tile.ar_video_url}`
    const playUrl = arBlobCache.get(rawUrl) || rawUrl
    if (video.getAttribute('src') !== playUrl) {
      video.pause()
      video.setAttribute('src', playUrl)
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
    revealWhenFrameReady()

    updateOpenButton(tile)
    controlsEl.classList.add('show')
    renderChips()
    statusEl.textContent = `Page ${pageInfo.page_num} • Clip ${tile.badge_num}`
  }

  function setupStepper(allPages, currentPage) {
    const idx = allPages.findIndex((p) => p.page_num === currentPage.page_num)
    const prevP = allPages[(idx - 1 + allPages.length) % allPages.length]
    const nextP = allPages[(idx + 1) % allPages.length]
    prevBtn.href = pageHref(prevP.page_num)
    nextBtn.href = pageHref(nextP.page_num)
    pageLabelBtn.textContent = `Page ${currentPage.page_num} ▾`

    pageMenu.innerHTML = ''
    allPages.forEach((p) => {
      const a = document.createElement('a')
      a.className = 'pm-item' + (p.page_num === currentPage.page_num ? ' current' : '')
      a.href = pageHref(p.page_num)
      a.textContent = `p.${p.page_num}`
      pageMenu.appendChild(a)
    })
    pageLabelBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      pageMenu.classList.toggle('open')
    })
    document.addEventListener('click', () => pageMenu.classList.remove('open'))
  }

  function handleCanvasTap(ev) {
    if (!cameraRef || !raycaster || !pageGroup || !pageGroup.visible) return
    const rect = canvas.getBoundingClientRect()
    const cx = ev.clientX - rect.left
    const cy = ev.clientY - rect.top
    const ndc = new THREE.Vector2((cx / rect.width) * 2 - 1, -(cy / rect.height) * 2 + 1)

    raycaster.setFromCamera(ndc, cameraRef)
    const hits = raycaster.intersectObjects(slots.map((s) => s.hitPlane), false)
    if (hits.length > 0) {
      const slot = slots.find((s) => s.hitPlane === hits[0].object)
      if (slot) {
        if (slot.tile.clip_id === activeClipId) {
          if (video.paused) { video.play().catch(() => {}); pauseBtn.textContent = 'Pause' }
          else { video.pause(); pauseBtn.textContent = 'Play' }
        } else {
          activateSlot(slot, true)
        }
        return
      }
    }

    const v = new THREE.Vector3()
    for (const slot of slots) {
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
          activateSlot(slot, true)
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

  function createSinglePageModule(singleTarget) {
    return {
      name: 'single-page-tracker',
      onStart: () => {
        const {scene, camera} = XR8.Threejs.xrScene()
        cameraRef = camera
        raycaster = new THREE.Raycaster()

        // Single shared VideoTexture (official flyer pattern + zero stretch UV crop)
        video = document.createElement('video')
        video.setAttribute('preload', 'auto')
        video.setAttribute('loop', '')
        video.setAttribute('muted', '')
        video.setAttribute('playsinline', '')
        video.setAttribute('webkit-playsinline', '')
        video.muted = true
        video.addEventListener('loadedmetadata', updateUVCrop)
        video.addEventListener('playing', () => {
          if (activeClipId && videoObj) {
            if (loadingEl) loadingEl.classList.remove('show')
            updateUVCrop()
            videoObj.visible = true
          }
        })

        texture = new THREE.VideoTexture(video)
        if ('colorSpace' in texture) texture.colorSpace = THREE.SRGBColorSpace
        else texture.encoding = THREE.sRGBEncoding
        texture.generateMipmaps = false
        texture.minFilter = THREE.LinearFilter
        texture.magFilter = THREE.LinearFilter
        texture.crossOrigin = 'anonymous'

        videoObj = new THREE.Mesh(
          new THREE.PlaneGeometry(1, 1),
          new THREE.MeshBasicMaterial({map: texture, toneMapped: false})
        )
        videoObj.visible = false

        pageGroup = new THREE.Group()
        pageGroup.visible = false
        targetBox = makeWireRect(0x00ff66, 0.002)
        targetBox.visible = false
        pageGroup.add(targetBox)
        scene.add(pageGroup)

        const hitGeom = new THREE.PlaneGeometry(1, 1)
        const hitMat = new THREE.MeshBasicMaterial({transparent: true, opacity: 0, depthWrite: false})

        slots = pageInfo.tiles.map((tile) => {
          const holder = new THREE.Group()
          const hitPlane = new THREE.Mesh(hitGeom, hitMat)
          const wire = makeWireRect(0xffdd00, 0.003)
          wire.visible = false
          holder.add(hitPlane)
          holder.add(wire)
          pageGroup.add(holder)
          return {tile, holder, hitPlane, wire, posX: 0, posY: 0, planeW: 0.3, planeH: 0.2, aspect: 1.5}
        })

        // Default base dimensions from CLI JSON properties until imagescanning fires
        const p = singleTarget.properties
        const initW = p.isRotated ? 1.0 : p.width / p.height
        const initH = p.isRotated ? p.width / p.height : 1.0
        sizeSlotsOnce(initW, initH)

        // Prefetch clips for this single page gently in the background
        slots.forEach((s) => prefetchClip(`${ASSET_PREFIX}${s.tile.ar_video_url}`))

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
          statusEl.textContent = `Loading Page ${pageInfo.page_num}...`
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
            const list = detail && Array.isArray(detail.imageTargets) ? detail.imageTargets : []
            scanCount = list.length
            const tgt = list.find((t) => t.name === pageInfo.target_name) || list[0]
            if (tgt && tgt.geometry && tgt.geometry.scaledWidth && tgt.geometry.scaledHeight) {
              sizeSlotsOnce(tgt.geometry.scaledWidth, tgt.geometry.scaledHeight)
            }
            trackStatus = 'scanning'
            statusEl.textContent = `Point at Page ${pageInfo.page_num}`
            setDebug()
          },
        },
        {
          event: 'reality.imagefound',
          process: ({detail}) => {
            if (detail.name !== pageInfo.target_name) return
            if (lostTimer) { clearTimeout(lostTimer); lostTimer = null }
            if (!slotsSized && detail.scaledWidth && detail.scaledHeight) {
              sizeSlotsOnce(detail.scaledWidth, detail.scaledHeight)
            }
            lastScale = detail.scale || 1
            // Official 8thwall/web flyer transform (ZERO double-scaling!)
            pageGroup.position.copy(detail.position)
            pageGroup.quaternion.copy(detail.rotation)
            pageGroup.scale.set(lastScale, lastScale, lastScale)
            pageGroup.visible = true
            trackStatus = 'locked'
            setDebug()
            const activeSlot = slots.find((s) => s.tile.clip_id === activeClipId) || slots[0]
            activateSlot(activeSlot, false)
          },
        },
        {
          event: 'reality.imageupdated',
          process: ({detail}) => {
            if (detail.name !== pageInfo.target_name) return
            if (lostTimer) { clearTimeout(lostTimer); lostTimer = null }
            lastScale = detail.scale || 1
            pageGroup.position.copy(detail.position)
            pageGroup.quaternion.copy(detail.rotation)
            pageGroup.scale.set(lastScale, lastScale, lastScale)
            pageGroup.visible = true
            trackStatus = 'locked'
            setDebug()
          },
        },
        {
          event: 'reality.imagelost',
          process: ({detail}) => {
            if (detail.name !== pageInfo.target_name) return
            pageGroup.visible = false
            if (loadingEl) loadingEl.classList.remove('show')
            trackStatus = 'lost'
            statusEl.textContent = `Point at Page ${pageInfo.page_num}`
            setDebug()
            if (lostTimer) clearTimeout(lostTimer)
            lostTimer = setTimeout(() => {
              if (!pageGroup.visible && video) video.pause()
              lostTimer = null
            }, 800)
          },
        },
      ],
    }
  }

  async function onXrLoaded() {
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('Open this page over HTTPS or on localhost to use the camera')
      }

      const bRes = await fetch(TARGETS_BUNDLE)
      if (!bRes.ok) throw new Error(`Failed to fetch ${TARGETS_BUNDLE} (HTTP ${bRes.status})`)
      const bundle = await bRes.json()
      const allPages = bundle.pages.slice().sort((a, b) => a.page_num - b.page_num)

      const requested = parseInt(PARAMS.get('p') || '', 10)
      pageInfo = allPages.find((p) => p.page_num === requested) || allPages[0]
      setupStepper(allPages, pageInfo)
      setDebug()

      // Fetch ONLY this page's standalone official CLI target JSON
      const targetJsonUrl = `${ASSET_PREFIX}image-targets/${pageInfo.target_name}.json`
      const tRes = await fetch(targetJsonUrl)
      if (!tRes.ok) throw new Error(`Failed to fetch ${targetJsonUrl} (HTTP ${tRes.status})`)
      const rawTarget = await tRes.json()
      const singleTarget = {
        ...rawTarget,
        imagePath: `${ASSET_PREFIX}${rawTarget.imagePath}`,
      }

      XR8.XrController.configure({
        disableWorldTracking: true,
        imageTargetData: [singleTarget],
      })

      XR8.addCameraPipelineModules([
        fullWindowCanvasModule,
        XR8.GlTextureRenderer.pipelineModule(),
        XR8.Threejs.pipelineModule(),
        XR8.XrController.pipelineModule(),
        createSinglePageModule(singleTarget),
      ])

      statusEl.textContent = `Starting camera for Page ${pageInfo.page_num}...`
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
