//! Draws lists of rectangles and glyphs with one instanced pipeline.

use std::sync::Arc;

use bytemuck::{Pod, Zeroable};
use wgpu::util::DeviceExt;

use crate::font::{Plane, Upload, ATLAS};

pub const SOLID: u32 = 0;
pub const MASK: u32 = 1;
pub const COLOR: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct Inst {
    pub pos: [f32; 2],
    pub size: [f32; 2],
    pub uv: [f32; 2],
    pub color: [u8; 4],
    pub kind: u32,
}

/// What to draw: the grid scrolls and is clipped; the overlay stays put.
pub struct Scene<'a> {
    pub clear: [u8; 3],
    pub grid: &'a [Inst],
    pub overlay: &'a [Inst],
    /// Top left of the grid, then its visible size, in pixels.
    pub origin: [f32; 2],
    pub clip: [u32; 4],
    pub scroll: f32,
}

pub struct Gpu {
    pub instance: wgpu::Instance,
    pub adapter: wgpu::Adapter,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub format: wgpu::TextureFormat,
    pipeline: wgpu::RenderPipeline,
    bind_groups: [wgpu::BindGroup; 2],
    globals: [wgpu::Buffer; 2],
    atlas: [wgpu::Texture; 2],
    instances: wgpu::Buffer,
    capacity: usize,
}

type Error = Box<dyn std::error::Error>;

impl Gpu {
    /// Creates the device, and a surface when `target` is given.
    pub fn new(
        desc: wgpu::InstanceDescriptor,
        target: Option<Arc<winit::window::Window>>,
    ) -> Result<(Self, Option<wgpu::Surface<'static>>), Error> {
        let instance = wgpu::Instance::new(desc);
        let surface = target.map(|w| instance.create_surface(w)).transpose()?;
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            // A terminal is light work: stay on the integrated GPU.
            power_preference: wgpu::PowerPreference::LowPower,
            compatible_surface: surface.as_ref(),
            ..Default::default()
        }))?;
        let (device, queue) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                label: Some("console"),
                required_limits:
                    wgpu::Limits::downlevel_defaults().using_resolution(adapter.limits()),
                memory_hints: wgpu::MemoryHints::MemoryUsage,
                ..Default::default()
            }))?;
        // Plain (not sRGB) 8-bit colour, so blending matches browsers and terminals.
        let format = match &surface {
            Some(s) => {
                let formats = s.get_capabilities(&adapter).formats;
                formats
                    .iter()
                    .copied()
                    .find(|f| {
                        matches!(
                            f,
                            wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba8Unorm
                        )
                    })
                    .or_else(|| formats.first().copied())
                    .ok_or("this GPU cannot draw to the window")?
            }
            None => wgpu::TextureFormat::Rgba8Unorm,
        };
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("cells"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shader.wgsl").into()),
        });
        let texture = |label, format| {
            device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width: ATLAS,
                    height: ATLAS,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
                texture_binding_view_dimension: None,
            })
        };
        let atlas = [
            texture("glyph masks", wgpu::TextureFormat::R8Unorm),
            texture("colour glyphs", wgpu::TextureFormat::Rgba8Unorm),
        ];
        let attributes = wgpu::vertex_attr_array![
            0 => Float32x2, 1 => Float32x2, 2 => Float32x2, 3 => Unorm8x4, 4 => Uint32
        ];
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("cells"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: size_of::<Inst>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &attributes,
                })],
            },
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleStrip,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        // One set of globals for the scrolling grid, one for the fixed overlay.
        let globals = [0, 1].map(|_| {
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("globals"),
                contents: &[0; 16],
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            })
        });
        let views = [0, 1].map(|i: usize| atlas[i].create_view(&Default::default()));
        let bind_groups = [0, 1].map(|i: usize| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("cells"),
                layout: &pipeline.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: globals[i].as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&views[0]),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(&views[1]),
                    },
                ],
            })
        });
        let capacity = 16 * 1024;
        let instances = instance_buffer(&device, capacity);
        let gpu = Self {
            instance,
            adapter,
            device,
            queue,
            format,
            pipeline,
            bind_groups,
            globals,
            atlas,
            instances,
            capacity,
        };
        Ok((gpu, surface))
    }

    pub fn upload(&self, uploads: &mut Vec<Upload>) {
        for u in uploads.drain(..) {
            let (texture, bytes) = match u.plane {
                Plane::Mask => (&self.atlas[0], 1),
                Plane::Color => (&self.atlas[1], 4),
            };
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d {
                        x: u.x,
                        y: u.y,
                        z: 0,
                    },
                    aspect: wgpu::TextureAspect::All,
                },
                &u.data,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(u.w * bytes),
                    rows_per_image: None,
                },
                wgpu::Extent3d {
                    width: u.w,
                    height: u.h,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    pub fn draw(&mut self, view: &wgpu::TextureView, size: [u32; 2], scene: &Scene) {
        let total = scene.grid.len() + scene.overlay.len();
        if total > self.capacity {
            self.capacity = total.next_power_of_two();
            self.instances = instance_buffer(&self.device, self.capacity);
        }
        let screen = size.map(|v| v as f32);
        let [x, y] = scene.origin;
        for (buffer, offset) in self.globals.iter().zip([[x, y + scene.scroll], [x, y]]) {
            self.queue
                .write_buffer(buffer, 0, bytemuck::cast_slice(&[screen, offset]));
        }
        let split = scene.grid.len() as u32;
        if !scene.grid.is_empty() {
            self.queue
                .write_buffer(&self.instances, 0, bytemuck::cast_slice(scene.grid));
        }
        if !scene.overlay.is_empty() {
            let at = size_of_val(scene.grid) as u64;
            self.queue
                .write_buffer(&self.instances, at, bytemuck::cast_slice(scene.overlay));
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        {
            let [r, g, b] = scene.clear.map(|v| v as f64 / 255.0);
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("cells"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color { r, g, b, a: 1.0 }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_vertex_buffer(0, self.instances.slice(..));
            let [cx, cy, cw, ch] = scene.clip;
            let (cx, cy) = (cx.min(size[0]), cy.min(size[1]));
            let (cw, ch) = (cw.min(size[0] - cx), ch.min(size[1] - cy));
            if split > 0 && cw > 0 && ch > 0 {
                pass.set_scissor_rect(cx, cy, cw, ch);
                pass.set_bind_group(0, &self.bind_groups[0], &[]);
                pass.draw(0..4, 0..split);
            }
            if !scene.overlay.is_empty() {
                pass.set_scissor_rect(0, 0, size[0], size[1]);
                pass.set_bind_group(0, &self.bind_groups[1], &[]);
                pass.draw(0..4, split..total as u32);
            }
        }
        self.queue.submit([encoder.finish()]);
    }

    /// Blocks until the GPU has finished everything submitted so far.
    pub fn wait(&self) {
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
    }

    /// Draws off screen and reads the pixels back as RGBA.
    pub fn snapshot(&mut self, size: [u32; 2], scene: &Scene) -> Result<Vec<u8>, Error> {
        let extent = wgpu::Extent3d {
            width: size[0],
            height: size[1],
            depth_or_array_layers: 1,
        };
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("snapshot"),
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        self.draw(&texture.create_view(&Default::default()), size, scene);
        // Copies need rows aligned to 256 bytes.
        let stride = (size[0] * 4).next_multiple_of(256);
        let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("readback"),
            size: (stride * size[1]) as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(stride),
                    rows_per_image: None,
                },
            },
            extent,
        );
        self.queue.submit([encoder.finish()]);
        buffer.slice(..).map_async(wgpu::MapMode::Read, |_| {});
        self.device.poll(wgpu::PollType::wait_indefinitely())?;
        let data = buffer.slice(..).get_mapped_range()?;
        let row = size[0] as usize * 4;
        Ok(data
            .chunks(stride as usize)
            .flat_map(|r| r[..row].to_vec())
            .collect())
    }
}

fn instance_buffer(device: &wgpu::Device, capacity: usize) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("instances"),
        size: (capacity * size_of::<Inst>()) as u64,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}
