if (typeof AFRAME === 'undefined') {
	throw new Error('Component attempted to register before AFRAME was available.');
}

const {StreamedSong, supportsStreamedSong} = require('../utils/streamed-song');
const {MediaCapture} = require('../utils/media-capture');
const {isAacSong, AAC_SONG_GAIN, MAX_SPARE_DECODE} = require('../utils');

var audioBufferCache = {};

const MAX_PRELOADED_SONGS = 3;

const SPARE_ELEMENTS = MAX_PRELOADED_SONGS + 2;
const spareElements = [];
const unlockedElements = new WeakSet();
const mediaNodes = new WeakMap();

function unlockSpareElements() {
	while (spareElements.length < SPARE_ELEMENTS) {
		const audio = document.createElement('audio');
		audio.play().catch(() => {});
		audio.pause();
		unlockedElements.add(audio);
		spareElements.push(audio);
	}
}

function createSongElement(src) {
	const audio = spareElements.pop() || document.createElement('audio');
	audio.crossOrigin = 'anonymous';
	audio.preload = 'metadata';
	audio.setAttribute('src', src);
	return audio;
}

function recycleSongElement(audio) {
	audio.removeAttribute('src');
	audio.load();
	if (unlockedElements.has(audio) && spareElements.length < SPARE_ELEMENTS) {
		spareElements.push(audio);
	}
}

function whenPlaying(audio) {
	if (!audio.paused && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
		return Promise.resolve();
	}
	return new Promise(resolve => audio.addEventListener('playing', resolve, {once: true}));
}

/**
 * Audio visualizer component for A-Frame using AnalyserNode.
 */
AFRAME.registerComponent('audioanalyser', {
	schema: {
		isSafari: {default: false},
		pitchCompensationTreshold: {default: 0.1},
		beatDetectionDecay: {default: 0.99},
		beatDetectionMinVolume: {default: 15},
		beatDetectionThrottle: {default: 250},
		cache: {default: false},
		downloadFilesFirst: {default: false},
		enabled: {default: true},
		enableBeatDetection: {default: true},
		enableLevels: {default: true},
		enableWaveform: {default: true},
		enableVolume: {default: true},
		fftSize: {default: 2048},
		smoothingTimeConstant: {default: 0.8},
		pitchCompensation: {default: true},
		speed: {default: 1.0},
		src: {
			parse: function (val) {
				if (val.constructor !== String) {
					return val;
				}
				if (val.startsWith('#') || val.startsWith('.')) {
					return document.querySelector(val);
				}
				return val;
			},
		},
		unique: {default: false},
	},

	init: function () {
		this.audioEl = null;
		this.levels = null;
		this.waveform = null;
		this.volume = 0;
		this.xhr = null;
		this.preloadedSongs = new Map();

		this.initContext();
		this.el.sceneEl.addEventListener('songpreload', e => this.preloadSong(e.detail.src));
		const onGesture = () => {
			this.hadGesture = true;
			unlockSpareElements();
		};
		['click', 'touchend', 'keydown'].forEach(type => document.addEventListener(type, onGesture, true));
	},

	update: function (oldData) {
		var analyser = this.analyser;
		var data = this.data;

		// Update analyser stuff.
		if (oldData.fftSize !== data.fftSize || oldData.smoothingTimeConstant !== data.smoothingTimeConstant) {
			analyser.fftSize = data.fftSize;
			analyser.smoothingTimeConstant = data.smoothingTimeConstant;
			this.levels = new Uint8Array(analyser.frequencyBinCount);
			this.waveform = new Uint8Array(analyser.fftSize);
		}

		if (!data.src) {
			return;
		}
		if (oldData.src !== data.src) {
			this.releaseSources();
		}
		if (!this.mediaSource && !this.audioSource) {
			this.refreshSource(data.speed);
		}
	},

	releaseSources: function () {
		if (this.xhr) {
			this.xhr.abort();
			this.xhr = null;
		}
		if (this.streamedSong) {
			this.streamedSong.release();
			this.streamedSong = null;
		}
		if (this.audioSource) {
			this.audioSource.disconnect();
			this.audioSource = null;
		}
		if (this.mediaSource) {
			this.mediaSource.disconnect();
			this.mediaSource = null;
		}
		if (this.audio) {
			this.audio.pause();
			this.releaseRetiredAudio();
			this.retiredAudio = this.audio;
			this.audio = null;
		}
		this.mediaNodeCache = {};
		this.bufferConnected = false;
		this.mediaConnected = false;
	},

	releaseRetiredAudio: function () {
		if (this.retiredAudio) {
			recycleSongElement(this.retiredAudio);
			this.retiredAudio = null;
		}
	},

	/**
	 * Update spectrum on each frame.
	 */
	tick: function (t, dt) {
		var data = this.data;
		var volume;

		if (!data.enabled) {
			return;
		}

		// Levels (frequency).
		if (data.enableLevels || data.enableVolume) {
			this.analyser.getByteFrequencyData(this.levels);
		}

		// Waveform.
		if (data.enableWaveform) {
			this.analyser.getByteTimeDomainData(this.waveform);
		}

		// Average volume.
		if (data.enableVolume || data.enableBeatDetection) {
			var sum = 0;
			for (var i = 0; i < this.levels.length; i++) {
				sum += this.levels[i];
			}
			this.volume = sum / this.levels.length;
		}

		// Beat detection.
		if (data.enableBeatDetection) {
			volume = this.volume;
			if (!this.beatCutOff) {
				this.beatCutOff = volume;
			}
			if (volume > this.beatCutOff && volume > this.data.beatDetectionMinVolume) {
				this.beatCutOff = volume * 1.5;
				this.beatTime = 0;
			} else {
				if (this.beatTime <= this.data.beatDetectionThrottle) {
					this.beatTime += dt;
				} else {
					this.beatCutOff *= this.data.beatDetectionDecay;
					this.beatCutOff = Math.max(this.beatCutOff, this.data.beatDetectionMinVolume);
				}
			}
		}
	},

	initContext: function () {
		var data = this.data;
		var analyser;
		var gainNode;

		const contextConfig = {
			latencyHint: 'interactive',
			sinkId: 'default',
		};

		this.context = new (window.webkitAudioContext || window.AudioContext)(contextConfig);

		analyser = this.analyser = this.context.createAnalyser();
		gainNode = this.gainNode = this.context.createGain();
		this.mediaGainNode = this.context.createGain();
		this.songGainNode = this.context.createGain();
		this.songGainNode.connect(gainNode);
		gainNode.connect(analyser);
		analyser.connect(this.context.destination);
		analyser.fftSize = data.fftSize;
		analyser.smoothingTimeConstant = data.smoothingTimeConstant;
		this.levels = new Uint8Array(analyser.frequencyBinCount);
		this.waveform = new Uint8Array(analyser.fftSize);
	},

	refreshSource: function (speed) {
		const src = this.data.src;
		const isStale = () => this.data.src !== src;
		this.songGainNode.gain.value = isAacSong(src) ? AAC_SONG_GAIN : 1;

		if (this.isSafariOgg(src)) {
			this.getBufferSource().then(bufferSource => {
				if (isStale()) return;
				this.el.emit(
					'audioanalysersource',
					{source: bufferSource, mediaSource: null, audio: null, duration: bufferSource.buffer.duration},
					false
				);
			});
		} else {
			this.getMediaSource().then(source => {
				if (isStale()) return;
				const mediaFirst = this.data.pitchCompensation && speed >= this.data.pitchCompensationTreshold;
				const duration = this.audio ? this.audio.duration : 0;
				if (duration > 0 && duration <= (mediaFirst && this.data.isSafari ? MAX_SPARE_DECODE : 1800)) {
					if (mediaFirst) {
						this.el.emit(
							'audioanalysersource',
							{source: source, mediaSource: source, audio: this.audio, duration: this.audio.duration},
							false
						);
					}
					const streaming = mediaFirst && !/^(blob|data):/.test(src);
					// The song may already play the decoded copy (Safari at other speeds), keep it and the muted <audio> as they are.
					const copyInUse = () => mediaFirst && this.bufferConnected;
					(streaming ? whenPlaying(this.audio) : Promise.resolve()).then(() => {
						if (isStale() || copyInUse()) return;
						this.getBufferSource().then(bufferSource => {
							if (isStale() || copyInUse()) return;
							this.mediaGainNode.gain.value = mediaFirst ? 1 : 0;
							if (!mediaFirst) {
								this.el.emit(
									'audioanalysersource',
									{source: bufferSource, mediaSource: source, audio: this.audio, duration: bufferSource.buffer.duration},
									false
								);
							}
						});
					});
				} else {
					this.el.emit('audioanalysersource', {source, mediaSource: source, audio: this.audio, duration: this.audio.duration}, false);
				}
			});
		}
	},

	activateBufferSource: function (inUse) {
		if (this.audioSource !== inUse) this.renewBufferSource();
		// Disconnect media if connected, connect buffer source
		if (this.mediaSource && this.mediaConnected) {
			try {
				this.mediaGainNode.gain.value = 0;
			} catch (e) {
				console.log(e);
			}
			this.mediaConnected = false;
		}

		if (this.audioSource && !this.bufferConnected) {
			try {
				this.audioSource.connect(this.songGainNode);
			} catch (e) {
				console.log(e);
			}
			this.bufferConnected = true;
		}
		return this.audioSource;
	},

	// An AudioBufferSourceNode plays only once, so a stopped copy is swapped for a fresh one on the same buffer.
	renewBufferSource: function () {
		const old = this.audioSource;
		if (!(old instanceof AudioBufferSourceNode)) return;
		const source = (this.audioSource = this.context.createBufferSource());
		source.buffer = old.buffer;
		old.disconnect();
		if (this.bufferConnected) source.connect(this.songGainNode);
	},

	activateMediaSource: function () {
		// Disconnect buffer if connected, connect media node
		if (this.audioSource && this.bufferConnected) {
			try {
				this.audioSource.disconnect();
				this.getBufferSource(false);
			} catch (e) {
				console.log(e);
			}
			this.bufferConnected = false;
		}
		if (this.mediaSource && !this.mediaConnected) {
			try {
				this.mediaGainNode.gain.value = 1;
			} catch (e) {
				console.log(e);
			}
			this.mediaConnected = true;
		}
		return this.mediaSource;
	},

	suspendContext: function () {
		this.context.suspend();
	},

	resumeContext: function () {
		if (!this.firefoxZeroed) {
			this.context.resume();
		}
	},

	zeroFirefox: function () {
		this.firefoxZeroed = true;
		this.suspendContext();
	},

	unzeroFirefox: function (startPlaying) {
		this.firefoxZeroed = undefined;
		if (startPlaying) {
			this.resumeContext();
		}
	},

	/**
	 * Fetch and parse buffer to audio buffer. Resolve a source.
	 */
	fetchAudioBuffer: function (src) {
		// From cache.
		if (audioBufferCache[src]) {
			if (audioBufferCache[src].constructor === Promise) {
				return audioBufferCache[src];
			} else {
				return Promise.resolve(audioBufferCache[src]);
			}
		}

		if (!this.data.cache) {
			Object.keys(audioBufferCache).forEach(function (src) {
				delete audioBufferCache[src];
			});
		}

		audioBufferCache[src] = new Promise(resolve => {
			// Fetch if does not exist.
			const xhr = (this.xhr = new XMLHttpRequest());
			xhr.open('GET', src);
			xhr.responseType = 'arraybuffer';
			xhr.addEventListener('load', () => {
				// Support Webkit with callback.
				function cb(audioBuffer) {
					audioBufferCache[src] = audioBuffer;
					resolve(audioBuffer);
				}
				const ogg = this.isSafariOgg(src);
				var res = this.context[ogg ? 'decodeOggData' : 'decodeAudioData'](xhr.response, cb);
				if (!res && ogg) {
					res = this.context['decodeAudioData'](xhr.response, cb);
				}
				if (res && res.constructor === Promise) {
					res.then(cb).catch(console.error);
				}
			});
			xhr.send();
		});
		return audioBufferCache[src];
	},

	getBufferSource: function (onlySource = false) {
		var data = this.data;
		if (this.audioSource) {
			this.audioSource.disconnect();
		}
		const src = data.src;
		const decodeWhole = () => this.fetchAudioBuffer(src).then(() => this.createFullBufferSource(src));
		const song = this.getStreamedSong(src);
		const ready = song
			? song.playable.then(
					() => song.createSource(),
					error => {
						if (song.controller.signal.aborted) {
							throw error;
						}
						console.warn('Could not stream the song', error);
						this.streamedSongFailed = src;
						return decodeWhole();
					}
				)
			: decodeWhole();
		return ready
			.then(source => {
				this.audioSource = source;
				if (this.bufferConnected) {
					source.connect(this.songGainNode);
				}

				return source;
			})
			.catch(error => error.name !== 'AbortError' && console.error(error));
	},

	createFullBufferSource: function (src) {
		const source = this.context.createBufferSource();
		source.buffer = audioBufferCache[src];
		return source;
	},

	captureMedia: function (length) {
		if (!this.mediaCapture) {
			this.mediaCapture = new MediaCapture(this.context, this.mediaGainNode);
		}
		return this.mediaCapture.capture(length);
	},

	readSong: function (from, length) {
		const src = this.data.src;
		const start = Math.round(from * this.context.sampleRate);
		if (this.streamedSong && this.streamedSong.src === src && this.streamedSongFailed !== src) {
			return this.streamedSong.read(start, length);
		}
		const buffer = audioBufferCache[src];
		if (!buffer || buffer.constructor === Promise || start + length > buffer.length) {
			return Promise.resolve(null);
		}
		const left = buffer.getChannelData(0);
		const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
		const samples = new Float32Array(length);
		for (let i = 0; i < length; i++) {
			samples[i] = (left[start + i] + right[start + i]) / 2;
		}
		return Promise.resolve(samples);
	},

	isSafariOgg: function (src) {
		return this.data.isSafari && !isAacSong(src);
	},

	getStreamedSong: function (src) {
		// Safari decodes Ogg with oggdec, which only takes whole files.
		const canStream = !this.data.isSafari && !this.data.downloadFilesFirst && supportsStreamedSong(this.context);
		if (!canStream || this.streamedSongFailed === src) {
			return null;
		}
		if (!this.streamedSong || this.streamedSong.src !== src) {
			if (this.streamedSong) {
				this.streamedSong.release();
			}
			this.streamedSong = new StreamedSong(this.context, src, this.audio && isFinite(this.audio.duration) ? this.audio.duration : 0);
		}
		return this.streamedSong;
	},

	preloadSong: function (src) {
		const preloaded = this.preloadedSongs;
		if ((this.hadGesture && !spareElements.length) || preloaded.has(src) || (this.mediaNodeCache && this.mediaNodeCache[src])) {
			return;
		}
		preloaded.set(src, createSongElement(src));
		if (preloaded.size > MAX_PRELOADED_SONGS) {
			const [oldest, audio] = preloaded.entries().next().value;
			preloaded.delete(oldest);
			recycleSongElement(audio);
		}
	},

	takePreloadedSong: function (src) {
		const audio = this.preloadedSongs.get(src);
		this.preloadedSongs.delete(src);
		if (audio && this.hadGesture && !unlockedElements.has(audio) && spareElements.length) {
			recycleSongElement(audio);
			return null;
		}
		return audio;
	},

	getMediaSource: function (onlySource = false) {
		const nodeCache = this.mediaNodeCache || (this.mediaNodeCache = {});

		const captureThis = this;
		return new Promise(resolve => {
			const src = captureThis.data.src.constructor === String ? captureThis.data.src : captureThis.data.src.src;
			const cached = nodeCache[src];
			if (cached) {
				captureThis.audio = cached.audio;
				captureThis.mediaSource = cached.node;
				if (isFinite(cached.audio.duration)) {
					resolve(cached.node);
				} else {
					cached.audio.addEventListener('loadedmetadata', () => resolve(cached.node), {once: true});
				}
				return;
			}

			if (captureThis.data.src.constructor === String) {
				captureThis.audio = captureThis.takePreloadedSong(src) || createSongElement(src);
			} else {
				captureThis.audio = captureThis.data.src;
			}
			captureThis.audio.addEventListener('playing', () => captureThis.releaseRetiredAudio(), {once: true});
			const node = mediaNodes.get(captureThis.audio) || captureThis.context.createMediaElementSource(captureThis.audio);
			mediaNodes.set(captureThis.audio, node);

			captureThis.mediaSource = node;
			captureThis.mediaSource.connect(captureThis.mediaGainNode);
			captureThis.mediaGainNode.connect(captureThis.songGainNode);

			nodeCache[src] = {node, audio: captureThis.audio};

			const onMeta = () => {
				resolve(node);
			};

			if (isFinite(captureThis.audio.duration) && captureThis.audio.duration > 0) {
				onMeta();
			} else if (captureThis.audio) {
				captureThis.audio.addEventListener('loadedmetadata', onMeta, {once: true});
			}
		});
	},
});
