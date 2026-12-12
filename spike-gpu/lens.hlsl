// Liquid Glass lens, WPF ShaderEffect / ps_3_0 port of the CPU GlassLens.Render pass.
// The card-sized blurred backdrop arrives through a sampler property (WPF's
// implicit-input sampler does not bind in .NET Framework 4.8, verified 2026-12).
// `__TOKEN__` values are substituted before runtime compilation (sizes/params are
// fixed for the lifetime of one banner, so baking them costs nothing).

sampler2D InputTexture : register(s0);

static const float GLASS_W = __W__;
static const float GLASS_H = __H__;
static const float GLASS_RADIUS = __RADIUS__;
static const float GLASS_BEVEL = __BEVEL__;
static const float GLASS_LENS = __LENS__;
static const float GLASS_DOME = __DOME__;
static const float GLASS_DISPERSION = __DISPERSION__;
static const float GLASS_SATURATION = __SATURATION__;
static const float GLASS_LIFT = __LIFT__;

static const float SDF_EDGE = 0.75;

float Sdf(float2 p, float2 c, float2 limit, float radius) {
  float2 q = abs(p - c) - limit;
  float2 o = max(q, 0.0);
  return length(o) + min(max(q.x, q.y), 0.0) - radius;
}

float4 main(float2 uv : TEXCOORD) : COLOR {
  float2 size = float2(GLASS_W, GLASS_H);
  float2 center = (size - 1.0) * 0.5;
  float2 limit = size * 0.5 - GLASS_RADIUS;
  float2 px = uv * size;
  float2 texel = 1.0 / size;

  float inside = -Sdf(px, center, limit, GLASS_RADIUS);
  float safeBevel = max(1.0, GLASS_BEVEL);
  float t = saturate(inside / safeBevel);
  float falloff = 1.0 - t;
  falloff *= falloff;
  float bevelOffset = GLASS_LENS * safeBevel * falloff;

  float2 normal = float2(0.0, 0.0);
  if (bevelOffset > 0.001) {
    float gx = Sdf(px + float2(SDF_EDGE, 0.0), center, limit, GLASS_RADIUS)
             - Sdf(px - float2(SDF_EDGE, 0.0), center, limit, GLASS_RADIUS);
    float gy = Sdf(px + float2(0.0, SDF_EDGE), center, limit, GLASS_RADIUS)
             - Sdf(px - float2(0.0, SDF_EDGE), center, limit, GLASS_RADIUS);
    float lengthGrad = sqrt(gx * gx + gy * gy);
    if (lengthGrad > 1e-6) {
      normal = -float2(gx, gy) / lengthGrad;
    }
  }

  float2 u = (px - center) / (size * 0.5);
  float radialSq = min(dot(u, u), 1.0);
  float2 domeOffset = GLASS_DOME * size * 0.5 * radialSq * u;
  float2 base = px - domeOffset + normal * bevelOffset;
  float fringe = bevelOffset * GLASS_DISPERSION;

  float3 rgb;
  rgb.r = tex2D(InputTexture, (base + normal * fringe) * texel).r;
  rgb.g = tex2D(InputTexture, base * texel).g;
  rgb.b = tex2D(InputTexture, (base - normal * fringe) * texel).b;

  float luma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
  rgb = luma + (rgb - luma) * GLASS_SATURATION + GLASS_LIFT;
  return float4(saturate(rgb), 1.0);
}
