struct Globals { screen: vec2<f32>, offset: vec2<f32> };
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var mask_tex: texture_2d<f32>;
@group(0) @binding(2) var color_tex: texture_2d<f32>;

struct Out {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
  @location(2) @interpolate(flat) kind: u32,
};

@vertex
fn vs(@builtin(vertex_index) i: u32, @location(0) pos: vec2<f32>, @location(1) size: vec2<f32>,
      @location(2) uv: vec2<f32>, @location(3) color: vec4<f32>, @location(4) kind: u32) -> Out {
  let corner = vec2<f32>(f32(i & 1u), f32(i >> 1u));
  let p = (pos + g.offset + corner * size) / g.screen;
  var o: Out;
  o.pos = vec4<f32>(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  o.uv = uv + corner * size;
  o.color = color;
  o.kind = kind;
  return o;
}

// Glyphs are drawn 1:1 on whole pixels, so texels are loaded, never filtered.
@fragment
fn fs(in: Out) -> @location(0) vec4<f32> {
  let texel = vec2<i32>(floor(in.uv));
  if (in.kind == 1u) {
    return vec4<f32>(in.color.rgb, in.color.a * textureLoad(mask_tex, texel, 0).r);
  }
  if (in.kind == 2u) {
    let c = textureLoad(color_tex, texel, 0);
    return vec4<f32>(c.rgb, c.a * in.color.a);
  }
  return in.color;
}
