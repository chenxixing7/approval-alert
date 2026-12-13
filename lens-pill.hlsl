// Coordinates are physical pixels. The rounded bevel slopes into a flat face.
float3 theme : register(c0);
sampler2D backdrop : register(s0);

float4 main(float2 uv : TEXCOORD) : COLOR {
  float2 size = float2(__W__, __H__);
  float2 p = (uv - 0.5) * size;
  float2 q = abs(p) - size * 0.5 + __RADIUS__;
  float2 o = max(q, 0);
  float len = length(o);
  float depth = __RADIUS__ - len - min(max(q.x, q.y), 0);
  float2 axis = q.x > q.y ? float2(1,0) : float2(0,1);
  float2 n = -sign(p) * (len > 0 ? o / max(len,0.0001) : axis);
  float u = saturate(1 - depth / __BEVEL__);
  // One coordinate for all channels. Circular inward refraction, capped to the capsule radius.
  float shift = __LENS__ * (1.0 - sqrt(saturate(1.0 - u*u)));
  float2 sampleUV = 0.5 + (p + n*shift) / (size + 2.0*__PAD__);
  float band = saturate(1 - max(0,depth*20.0/__BEVEL__ - 0.67)/1.3);
  float shine = lerp(0.35,0.6,theme.z)*n.y*n.y*band;
  return float4(lerp(tex2D(backdrop,sampleUV).rgb,1.0,shine),1);
}
