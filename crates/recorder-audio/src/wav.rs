use std::fs::File;
use std::io::{BufWriter, Cursor, Read, Write};
use std::path::Path;

use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;

use crate::error::AudioError;

/// Interleaved floating-point PCM buffer normalized to `[-1.0, 1.0]`.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioBuffer {
    pub samples: Vec<f32>,
    pub sample_rate_hz: u32,
    pub channels: u16,
}

impl AudioBuffer {
    pub fn new(samples: Vec<f32>, sample_rate_hz: u32, channels: u16) -> Result<Self, AudioError> {
        if sample_rate_hz == 0 {
            return Err(AudioError::InvalidInput(
                "sample_rate_hz must be > 0".to_string(),
            ));
        }
        if channels == 0 {
            return Err(AudioError::InvalidInput("channels must be > 0".to_string()));
        }
        if !samples.len().is_multiple_of(channels as usize) {
            return Err(AudioError::InvalidInput(format!(
                "sample count {} is not divisible by channel count {channels}",
                samples.len()
            )));
        }
        Ok(Self {
            samples,
            sample_rate_hz,
            channels,
        })
    }

    pub fn silence(duration_ms: f64, sample_rate_hz: u32, channels: u16) -> Result<Self, AudioError> {
        let frames = ((duration_ms.max(0.0) / 1000.0) * f64::from(sample_rate_hz)).round() as usize;
        Self::new(
            vec![0.0_f32; frames * channels as usize],
            sample_rate_hz,
            channels,
        )
    }

    pub fn frame_count(&self) -> usize {
        self.samples.len() / self.channels.max(1) as usize
    }

    pub fn duration_ms(&self) -> f64 {
        if self.sample_rate_hz == 0 {
            return 0.0;
        }
        (self.frame_count() as f64 / f64::from(self.sample_rate_hz)) * 1000.0
    }

    pub fn is_empty(&self) -> bool {
        self.samples.is_empty()
    }

    pub fn peak_linear(&self) -> f32 {
        self.samples
            .iter()
            .copied()
            .fold(0.0_f32, |acc, s| acc.max(s.abs()))
    }

    pub fn rms_in_window(&self, start_ms: f64, end_ms: f64) -> f64 {
        let total_frames = self.frame_count();
        if total_frames == 0 || end_ms <= start_ms {
            return 0.0;
        }
        let sr = f64::from(self.sample_rate_hz);
        let start_frame = ((start_ms.max(0.0) / 1000.0) * sr).floor() as usize;
        let end_frame = (((end_ms.max(0.0) / 1000.0) * sr).ceil() as usize).min(total_frames);
        if end_frame <= start_frame {
            return 0.0;
        }
        let ch = self.channels as usize;
        let slice = &self.samples[start_frame * ch..end_frame * ch];
        if slice.is_empty() {
            return 0.0;
        }
        let sum_sq: f64 = slice.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        (sum_sq / slice.len() as f64).sqrt()
    }

    pub fn rms_db_in_window(&self, start_ms: f64, end_ms: f64) -> f64 {
        let rms = self.rms_in_window(start_ms, end_ms);
        20.0 * rms.max(1e-9).log10()
    }

    pub fn to_mono(&self) -> Self {
        if self.channels == 1 {
            return self.clone();
        }
        let ch = self.channels as usize;
        let frames = self.frame_count();
        let mut mono = Vec::with_capacity(frames);
        for frame in 0..frames {
            let base = frame * ch;
            let mut sum = 0.0_f32;
            for c in 0..ch {
                sum += self.samples[base + c];
            }
            mono.push(sum / ch as f32);
        }
        Self {
            samples: mono,
            sample_rate_hz: self.sample_rate_hz,
            channels: 1,
        }
    }

    pub fn to_channels(&self, target_channels: u16) -> Result<Self, AudioError> {
        if target_channels == 0 {
            return Err(AudioError::InvalidInput(
                "target_channels must be > 0".to_string(),
            ));
        }
        if self.channels == target_channels {
            return Ok(self.clone());
        }
        let frames = self.frame_count();
        let mut out = Vec::with_capacity(frames * target_channels as usize);
        if self.channels == 1 && target_channels == 2 {
            for &s in &self.samples {
                out.push(s);
                out.push(s);
            }
        } else {
            let mono = self.to_mono();
            for &s in &mono.samples {
                for _ in 0..target_channels {
                    out.push(s);
                }
            }
        }
        Ok(Self {
            samples: out,
            sample_rate_hz: self.sample_rate_hz,
            channels: target_channels,
        })
    }
}

/// Decodes WAV, MP3, OGG/Vorbis, or FLAC from disk via `symphonia`.
pub fn decode_audio_file(path: impl AsRef<Path>) -> Result<AudioBuffer, AudioError> {
    let path_ref = path.as_ref();
    let file = File::open(path_ref).map_err(|source| AudioError::Io {
        path: path_ref.to_path_buf(),
        source,
    })?;
    let mut hint = Hint::new();
    if let Some(ext) = path_ref.extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }
    decode_media_source(Box::new(file), hint)
}

/// Decodes WAV, MP3, OGG/Vorbis, or FLAC from an in-memory byte slice via `symphonia`.
pub fn decode_audio_bytes(bytes: &[u8], extension_hint: Option<&str>) -> Result<AudioBuffer, AudioError> {
    let mut hint = Hint::new();
    if let Some(ext) = extension_hint {
        hint.with_extension(ext);
    }
    decode_media_source(Box::new(Cursor::new(bytes.to_vec())), hint)
}

fn decode_media_source(source: Box<dyn MediaSource>, hint: Hint) -> Result<AudioBuffer, AudioError> {
    let mss = MediaSourceStream::new(source, Default::default());
    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| AudioError::Decode(format!("Failed to probe audio container: {e}")))?;

    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| AudioError::Decode("No supported audio track found".to_string()))?;

    let track_id = track.id;
    let audio_params = track
        .codec_params
        .as_ref()
        .and_then(|c| c.audio())
        .ok_or_else(|| AudioError::Decode("Audio track missing codec parameters".to_string()))?
        .clone();
    let sample_rate_hz = audio_params
        .sample_rate
        .ok_or_else(|| AudioError::Decode("Audio track missing sample rate".to_string()))?;
    let channels = audio_params
        .channels
        .as_ref()
        .map(|c| c.count() as u16)
        .unwrap_or(1)
        .max(1);

    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(&audio_params, &AudioDecoderOptions::default())
        .map_err(|e| AudioError::Decode(format!("Failed to initialize audio decoder: {e}")))?;

    let mut samples: Vec<f32> = Vec::new();
    let mut packet_buf: Vec<f32> = Vec::new();
    let mut detected_channels = channels;

    loop {
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(SymphoniaError::IoError(err)) if err.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                return Err(AudioError::Decode(format!("Packet read error: {e}")));
            }
        };

        if packet.track_id != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = decoded.spec();
                detected_channels = spec.channels().count() as u16;
                packet_buf.clear();
                decoded.copy_to_vec_interleaved::<f32>(&mut packet_buf);
                samples.extend_from_slice(&packet_buf);
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(e) => return Err(AudioError::Decode(format!("Decode error: {e}"))),
        }
    }

    AudioBuffer::new(samples, sample_rate_hz, detected_channels.max(1))
}

/// Encodes an [`AudioBuffer`] into canonical 16-bit PCM RIFF WAV bytes.
pub fn encode_wav_pcm16_bytes(buffer: &AudioBuffer) -> Result<Vec<u8>, AudioError> {
    let channels = buffer.channels;
    let sample_rate = buffer.sample_rate_hz;
    let bits_per_sample: u16 = 16;
    let byte_rate = sample_rate
        .checked_mul(u32::from(channels))
        .and_then(|v| v.checked_mul(u32::from(bits_per_sample / 8)))
        .ok_or_else(|| AudioError::WavFormat("WAV byte rate overflow".to_string()))?;
    let block_align = channels * (bits_per_sample / 8);
    let data_bytes = (buffer.samples.len() * 2) as u32;
    let riff_size = 36_u32
        .checked_add(data_bytes)
        .ok_or_else(|| AudioError::WavFormat("WAV payload exceeds 4GB RIFF limit".to_string()))?;

    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16_u32.to_le_bytes()); // PCM fmt chunk size
    out.extend_from_slice(&1_u16.to_le_bytes()); // AudioFormat = 1 (PCM)
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits_per_sample.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());

    for &s in &buffer.samples {
        let clamped = s.clamp(-1.0, 1.0);
        let q = (clamped * 32767.0).round() as i16;
        out.extend_from_slice(&q.to_le_bytes());
    }

    Ok(out)
}

/// Writes an [`AudioBuffer`] as a 16-bit PCM WAV file.
pub fn write_wav_pcm16(path: impl AsRef<Path>, buffer: &AudioBuffer) -> Result<(), AudioError> {
    let path_ref = path.as_ref();
    if let Some(parent) = path_ref.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|source| AudioError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
        }
    }
    let bytes = encode_wav_pcm16_bytes(buffer)?;
    let file = File::create(path_ref).map_err(|source| AudioError::Io {
        path: path_ref.to_path_buf(),
        source,
    })?;
    let mut writer = BufWriter::new(file);
    writer.write_all(&bytes).map_err(|source| AudioError::Io {
        path: path_ref.to_path_buf(),
        source,
    })?;
    writer.flush().map_err(|source| AudioError::Io {
        path: path_ref.to_path_buf(),
        source,
    })?;
    Ok(())
}

/// Pure-Rust RIFF WAV reader supporting PCM16, PCM24, PCM32, and IEEE float32.
pub fn read_wav_bytes(bytes: &[u8]) -> Result<AudioBuffer, AudioError> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(AudioError::WavFormat(
            "Invalid RIFF/WAVE header".to_string(),
        ));
    }

    let mut cursor = Cursor::new(&bytes[12..]);
    let mut audio_format = 0_u16;
    let mut channels = 0_u16;
    let mut sample_rate = 0_u32;
    let mut bits_per_sample = 0_u16;
    let mut found_fmt = false;
    let mut pcm_data: Option<&[u8]> = None;

    let mut offset = 12_usize;
    while offset + 8 <= bytes.len() {
        let mut id = [0_u8; 4];
        cursor
            .read_exact(&mut id)
            .map_err(|e| AudioError::WavFormat(e.to_string()))?;
        let mut len_buf = [0_u8; 4];
        cursor
            .read_exact(&mut len_buf)
            .map_err(|e| AudioError::WavFormat(e.to_string()))?;
        let chunk_len = u32::from_le_bytes(len_buf) as usize;
        offset += 8;

        if offset + chunk_len > bytes.len() {
            return Err(AudioError::WavFormat(
                "WAV chunk extends past EOF".to_string(),
            ));
        }

        let payload = &bytes[offset..offset + chunk_len];
        if &id == b"fmt " {
            if chunk_len < 16 {
                return Err(AudioError::WavFormat("WAV fmt chunk too short".to_string()));
            }
            audio_format = u16::from_le_bytes([payload[0], payload[1]]);
            channels = u16::from_le_bytes([payload[2], payload[3]]);
            sample_rate = u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]);
            bits_per_sample = u16::from_le_bytes([payload[14], payload[15]]);
            found_fmt = true;
        } else if &id == b"data" {
            pcm_data = Some(payload);
            break;
        }

        let advance = chunk_len + (chunk_len % 2);
        offset += advance;
        cursor.set_position((offset - 12) as u64);
    }

    if !found_fmt {
        return Err(AudioError::WavFormat("Missing WAV fmt chunk".to_string()));
    }
    let data = pcm_data.ok_or_else(|| AudioError::WavFormat("Missing WAV data chunk".to_string()))?;

    let samples = match (audio_format, bits_per_sample) {
        (1, 16) => data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| f32::from(i16::from_le_bytes(*c)) / 32768.0)
            .collect(),
        (1, 24) => data
            .as_chunks::<3>()
            .0
            .iter()
            .map(|c| {
                let raw = (i32::from(c[2]) << 24 | i32::from(c[1]) << 16 | i32::from(c[0]) << 8) >> 8;
                raw as f32 / 8_388_608.0
            })
            .collect(),
        (1, 32) => data
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| i32::from_le_bytes(*c) as f32 / 2_147_483_648.0)
            .collect(),
        (3, 32) => data
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| f32::from_le_bytes(*c))
            .collect(),
        _ => {
            return Err(AudioError::WavFormat(format!(
                "Unsupported WAV format={audio_format}, bits_per_sample={bits_per_sample}"
            )));
        }
    };

    AudioBuffer::new(samples, sample_rate, channels)
}
