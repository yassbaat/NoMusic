"""Build the extension's Spleeter 2-stem ONNX model file.

Merges sherpa-onnx's two Spleeter 2-stem networks (vocals and accompaniment,
MIT-licensed weights from Deezer) into one graph that outputs the vocal soft
mask directly:
  mask = (v + eps/2) / (v + music_weight * a + eps)

Enhancements over the original build:
- Exposes `music_weight` as a runtime scalar input (default 2.0 for voices-only,
  lower values such as 1.0 for gentler music suppression).
- Supports dynamic time-frame counts (multiples of 64, e.g. 256 frames / ~5.9 s
  for faster startup and seeking, or 512 frames / ~11.9 s) when the graph has
  no hardcoded frame reshapes.
- Supports symmetric per-channel INT8 weight quantization (--quant int8, ~19 MiB,
  compatible with both WebGPU and WASM) as well as fp16 storage (--quant fp16).

Usage:
  build_model.py <dir with vocals.onnx and accompaniment.onnx> <out.onnx> [--quant int8|fp16]
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import onnx
from onnx import compose, helper, numpy_helper

EPS = 1e-10


def prefixed(path: Path, prefix: str) -> onnx.GraphProto:
    model = onnx.load(path)
    return compose.add_prefix(model, prefix).graph


def quantize_weight_int8(init: onnx.TensorProto) -> tuple[list[onnx.TensorProto], list[onnx.NodeProto]]:
    """Symmetric per-channel INT8 quantization using universal ops (Cast + Mul),
    compatible with both ONNX Runtime WebGPU and WASM execution providers."""
    arr = numpy_helper.to_array(init).astype(np.float32)
    name = init.name
    # Per-channel along axis 0 (output channels for Conv/ConvTranspose/Gemm).
    axes = tuple(range(1, arr.ndim))
    max_abs = np.max(np.abs(arr), axis=axes, keepdims=True)
    scale = np.where(max_abs > 0, max_abs / 127.0, 1.0).astype(np.float32)
    q = np.clip(np.round(arr / scale), -127, 127).astype(np.int8)

    q_name = f"{name}_int8"
    s_name = f"{name}_scale"
    f_name = f"{name}_f32"
    inits = [
        numpy_helper.from_array(q, q_name),
        numpy_helper.from_array(scale, s_name),
    ]
    nodes = [
        helper.make_node("Cast", [q_name], [f_name], to=onnx.TensorProto.FLOAT),
        helper.make_node("Mul", [f_name, s_name], [name]),
    ]
    return inits, nodes


def main() -> None:
    parser = argparse.ArgumentParser(description="Build merged Spleeter 2-stem ONNX model.")
    parser.add_argument("src", type=Path, help="Directory containing vocals.onnx and accompaniment.onnx")
    parser.add_argument("out", type=Path, help="Output ONNX file path")
    parser.add_argument("--quant", choices=("int8", "fp16"), default="int8", help="Weight storage quantization")
    args = parser.parse_args()

    vocals = prefixed(args.src / "vocals.onnx", "v_")
    accomp = prefixed(args.src / "accompaniment.onnx", "a_")

    # Allow dynamic frames (multiples of 64, e.g. 256 for fast start or 512 for standard).
    x = helper.make_tensor_value_info("x", onnx.TensorProto.FLOAT, [2, "num_splits", "frames", 1024])
    music_weight = helper.make_tensor_value_info("music_weight", onnx.TensorProto.FLOAT, [1])

    nodes: list[onnx.NodeProto] = []
    for graph in (vocals, accomp):
        for node in graph.node:
            node.input[:] = ["x" if name == graph.input[0].name else name for name in node.input]
            nodes.append(node)

    # mask = (v + eps/2) / (v + music_weight * a + eps)
    v, a = vocals.output[0].name, accomp.output[0].name
    nodes += [
        helper.make_node("Mul", [a, "music_weight"], ["wa"]),
        helper.make_node("Add", [v, "half_eps"], ["num"]),
        helper.make_node("Add", [v, "wa"], ["sum"]),
        helper.make_node("Add", ["sum", "eps"], ["den"]),
        helper.make_node("Div", ["num", "den"], ["mask"]),
    ]

    raw_inits = list(vocals.initializer) + list(accomp.initializer) + [
        numpy_helper.from_array(np.array(EPS / 2, np.float32), "half_eps"),
        numpy_helper.from_array(np.array(EPS, np.float32), "eps"),
    ]

    final_inits: list[onnx.TensorProto] = []
    dequant_nodes: list[onnx.NodeProto] = []
    for init in raw_inits:
        if init.data_type == onnx.TensorProto.FLOAT and len(init.dims) > 1:
            if args.quant == "int8":
                q_inits, q_nodes = quantize_weight_int8(init)
                final_inits.extend(q_inits)
                dequant_nodes.extend(q_nodes)
            else:
                name = init.name
                fp16 = numpy_helper.from_array(numpy_helper.to_array(init).astype(np.float16), f"{name}_fp16")
                final_inits.append(fp16)
                dequant_nodes.append(helper.make_node("Cast", [f"{name}_fp16"], [name], to=onnx.TensorProto.FLOAT))
        else:
            final_inits.append(init)

    mask = helper.make_tensor_value_info("mask", onnx.TensorProto.FLOAT, [2, "num_splits", "frames", 1024])
    graph = helper.make_graph(
        dequant_nodes + nodes,
        f"spleeter_2stems_mask_{args.quant}",
        [x, music_weight],
        [mask],
        final_inits,
    )
    model = helper.make_model(graph, opset_imports=list(onnx.load(args.src / "vocals.onnx").opset_import))
    model.ir_version = 8
    onnx.checker.check_model(model)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    onnx.save(model, args.out)
    print(f"wrote {args.out} ({args.out.stat().st_size / 2**20:.1f} MiB, quant={args.quant})")


if __name__ == "__main__":
    main()
