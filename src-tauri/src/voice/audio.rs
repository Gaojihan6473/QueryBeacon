use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, StreamConfig};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
/// 16kHz * 16bit(2B) * 1ch * 40ms = 1280 字节/帧
pub const PCM_FRAME_BYTES: usize = 1280;

pub struct Pcm16kResampler {
    source_rate: u32,
    channels: usize,
    pos: f64,
    prev_sample: Option<f32>,
    pcm_buffer: Vec<u8>,
}

impl Pcm16kResampler {
    pub fn new(source_rate: u32, channels: u16) -> Self {
        Self {
            source_rate: source_rate.max(1),
            channels: usize::from(channels.max(1)),
            pos: 0.0,
            prev_sample: None,
            pcm_buffer: Vec::with_capacity(PCM_FRAME_BYTES * 2),
        }
    }

    pub fn push_interleaved_f32(&mut self, samples: &[f32], out_frames: &mut Vec<Vec<u8>>) {
        if samples.is_empty() {
            return;
        }
        let frame_count = samples.len() / self.channels;
        if frame_count == 0 {
            return;
        }

        let mut mono = Vec::with_capacity(frame_count);
        for frame in samples.chunks_exact(self.channels) {
            let sum: f32 = frame.iter().copied().sum();
            mono.push((sum / self.channels as f32).clamp(-1.0, 1.0));
        }

        if self.source_rate == TARGET_SAMPLE_RATE {
            for s in mono {
                self.push_i16_sample(s, out_frames);
            }
            return;
        }

        let step = self.source_rate as f64 / TARGET_SAMPLE_RATE as f64;
        let last_idx = mono.len() as f64;

        while self.pos < last_idx {
            let idx = self.pos.floor() as isize;
            let frac = (self.pos - idx as f64) as f32;

            let s0 = if idx < 0 {
                self.prev_sample.unwrap_or(mono[0])
            } else {
                mono[idx as usize]
            };
            let next_idx = (idx + 1).max(0) as usize;
            let sample = if next_idx < mono.len() {
                s0 + (mono[next_idx] - s0) * frac
            } else {
                s0
            };

            self.push_i16_sample(sample, out_frames);
            self.pos += step;
        }

        self.pos -= last_idx;
        self.prev_sample = mono.last().copied();
    }

    fn push_i16_sample(&mut self, sample: f32, out_frames: &mut Vec<Vec<u8>>) {
        let clamped = sample.clamp(-1.0, 1.0);
        let pcm = if clamped < 0.0 {
            (clamped * 32768.0).round() as i16
        } else {
            (clamped * 32767.0).round() as i16
        };
        self.pcm_buffer.extend_from_slice(&pcm.to_le_bytes());

        while self.pcm_buffer.len() >= PCM_FRAME_BYTES {
            let frame: Vec<u8> = self.pcm_buffer.drain(..PCM_FRAME_BYTES).collect();
            out_frames.push(frame);
        }
    }

    #[cfg(test)]
    pub fn flush_remainder(&mut self) -> Option<Vec<u8>> {
        if self.pcm_buffer.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.pcm_buffer))
        }
    }
}

pub struct MicCaptureHandle {
    stop_flag: Arc<AtomicBool>,
}

impl MicCaptureHandle {
    pub fn stop(&self) {
        self.stop_flag.store(true, Ordering::Release);
    }
}

impl Drop for MicCaptureHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 在专用线程中按需启动默认麦克风采集，收到停止信号或接收端关闭时立刻销毁 `cpal::Stream`，
/// 保证零常驻音频句柄与零后台内存占用。
pub fn spawn_mic_capture(tx: mpsc::Sender<Vec<u8>>) -> Result<MicCaptureHandle, String> {
    let stop_flag = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop_flag);
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

    std::thread::Builder::new()
        .name("qb-mic-capture".to_string())
        .spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_input_device() else {
                let _ = ready_tx.send(Err("未检测到可用麦克风设备".to_string()));
                return;
            };
            let supported = match device.default_input_config() {
                Ok(cfg) => cfg,
                Err(err) => {
                    let _ = ready_tx.send(Err(format!("读取麦克风配置失败：{err}")));
                    return;
                }
            };

            let sample_format = supported.sample_format();
            let config: StreamConfig = supported.into();
            let resampler =
                std::sync::Mutex::new(Pcm16kResampler::new(config.sample_rate.0, config.channels));

            let err_stop = Arc::clone(&thread_stop);
            let err_fn = move |err| {
                tracing::warn!("Microphone stream error: {err}");
                err_stop.store(true, Ordering::Release);
            };

            let stream_result = match sample_format {
                SampleFormat::F32 => {
                    let tx_cb = tx.clone();
                    let stop_cb = Arc::clone(&thread_stop);
                    device.build_input_stream(
                        &config,
                        move |data: &[f32], _| {
                            if stop_cb.load(Ordering::Acquire) {
                                return;
                            }
                            let mut frames = Vec::new();
                            if let Ok(mut rs) = resampler.lock() {
                                rs.push_interleaved_f32(data, &mut frames);
                            }
                            for frame in frames {
                                if tx_cb.try_send(frame).is_err() && tx_cb.is_closed() {
                                    stop_cb.store(true, Ordering::Release);
                                    break;
                                }
                            }
                        },
                        err_fn,
                        None,
                    )
                }
                SampleFormat::I16 => {
                    let tx_cb = tx.clone();
                    let stop_cb = Arc::clone(&thread_stop);
                    device.build_input_stream(
                        &config,
                        move |data: &[i16], _| {
                            if stop_cb.load(Ordering::Acquire) {
                                return;
                            }
                            let floats: Vec<f32> =
                                data.iter().map(|&s| s as f32 / 32768.0).collect();
                            let mut frames = Vec::new();
                            if let Ok(mut rs) = resampler.lock() {
                                rs.push_interleaved_f32(&floats, &mut frames);
                            }
                            for frame in frames {
                                if tx_cb.try_send(frame).is_err() && tx_cb.is_closed() {
                                    stop_cb.store(true, Ordering::Release);
                                    break;
                                }
                            }
                        },
                        err_fn,
                        None,
                    )
                }
                SampleFormat::U16 => {
                    let tx_cb = tx.clone();
                    let stop_cb = Arc::clone(&thread_stop);
                    device.build_input_stream(
                        &config,
                        move |data: &[u16], _| {
                            if stop_cb.load(Ordering::Acquire) {
                                return;
                            }
                            let floats: Vec<f32> = data
                                .iter()
                                .map(|&s| (s as f32 - 32768.0) / 32768.0)
                                .collect();
                            let mut frames = Vec::new();
                            if let Ok(mut rs) = resampler.lock() {
                                rs.push_interleaved_f32(&floats, &mut frames);
                            }
                            for frame in frames {
                                if tx_cb.try_send(frame).is_err() && tx_cb.is_closed() {
                                    stop_cb.store(true, Ordering::Release);
                                    break;
                                }
                            }
                        },
                        err_fn,
                        None,
                    )
                }
                _ => {
                    let _ = ready_tx.send(Err("当前麦克风采样格式暂不支持".to_string()));
                    return;
                }
            };

            let stream = match stream_result {
                Ok(s) => s,
                Err(err) => {
                    let _ = ready_tx.send(Err(format!("无法打开麦克风：{err}")));
                    return;
                }
            };

            if let Err(err) = stream.play() {
                let _ = ready_tx.send(Err(format!("无法启动麦克风采集：{err}")));
                return;
            }

            let _ = ready_tx.send(Ok(()));

            while !thread_stop.load(Ordering::Acquire) && !tx.is_closed() {
                std::thread::sleep(Duration::from_millis(20));
            }
            // stream 在此作用域结束时立即 drop，释放 Windows WASAPI 麦克风句柄
            drop(stream);
        })
        .map_err(|err| format!("创建录音线程失败：{err}"))?;

    ready_rx
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| "打开麦克风超时".to_string())??;

    Ok(MicCaptureHandle { stop_flag })
}

#[cfg(test)]
mod tests {
    use super::{Pcm16kResampler, PCM_FRAME_BYTES};

    #[test]
    fn downsamples_48k_stereo_to_exact_16k_frames() {
        let mut rs = Pcm16kResampler::new(48_000, 2);
        // 48kHz * 0.08s = 3840 stereo frames -> 16kHz * 0.08s = 1280 mono samples = 2560 bytes = 2 frames
        let samples = vec![0.25_f32; 3840 * 2];
        let mut frames = Vec::new();
        rs.push_interleaved_f32(&samples, &mut frames);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].len(), PCM_FRAME_BYTES);
        assert_eq!(frames[1].len(), PCM_FRAME_BYTES);
        assert!(rs.flush_remainder().is_none());
    }
}
