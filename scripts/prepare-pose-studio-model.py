#!/usr/bin/env python3
"""Prepare a compact, texture-free PoseWear model from the CC0 MakeHuman pack."""

import argparse
import array
import gzip
import json
import math
import struct
from pathlib import Path


SOURCE_MAGIC = b'VNMHJS02'
OUTPUT_MAGIC = b'PW3DMH01'


def _read_source(path):
    with gzip.open(path, 'rb') as source:
        prefix = source.read(12)
        if len(prefix) != 12 or prefix[:8] != SOURCE_MAGIC:
            raise ValueError('Input is not a supported MakeHuman model pack.')
        header_length = struct.unpack_from('<I', prefix, 8)[0]
        header_bytes = source.read(header_length)
        if len(header_bytes) != header_length:
            raise ValueError('Model pack metadata is truncated.')
        header = json.loads(header_bytes)
        padding = (4 - ((12 + header_length) % 4)) % 4
        if len(source.read(padding)) != padding:
            raise ValueError('Model pack data offset is truncated.')
        data = source.read()
    if header.get('version') != 2:
        raise ValueError('Unsupported MakeHuman model pack version.')
    return header, data


def _descriptor_bytes(data, descriptor, typecode, label):
    if not isinstance(descriptor, dict):
        raise ValueError(f'Model pack is missing {label}.')
    offset = descriptor.get('offset')
    length = descriptor.get('length')
    item_size = array.array(typecode).itemsize
    if not isinstance(offset, int) or not isinstance(length, int) or offset < 0 or length < 0:
        raise ValueError(f'Model pack has an invalid {label} descriptor.')
    end = offset + length * item_size
    if end > len(data):
        raise ValueError(f'Model pack {label} exceeds the data buffer.')
    values = array.array(typecode)
    values.frombytes(data[offset:end])
    if struct.pack('=I', 1) != struct.pack('<I', 1):
        values.byteswap()
    return values, data[offset:end]


def _shape_factors(muscle):
    def max_factor(value):
        return max(0.0, value * 2.0 - 1.0)

    def min_factor(value):
        return max(0.0, 1.0 - value * 2.0)

    factors = {
        'male': 0.5,
        'female': 0.5,
        'young': 1.0,
        'child': 0.0,
        'baby': 0.0,
        'old': 0.0,
        'african': 1.0 / 3.0,
        'asian': 1.0 / 3.0,
        'caucasian': 1.0 / 3.0,
        'maxmuscle': max_factor(muscle),
        'minmuscle': min_factor(muscle),
        'maxweight': 0.0,
        'minweight': 0.0,
        'maxheight': 0.0,
        'minheight': 0.0,
        'maxcup': 0.0,
        'mincup': 0.0,
        'maxfirmness': 0.0,
        'minfirmness': 0.0,
        'penis-length-incr': 0.0,
        'penis-length-decr': 0.0,
        'penis-circ-incr': 0.0,
        'penis-circ-decr': 0.0,
        'penis-testicles-incr': 0.0,
        'penis-testicles-decr': 0.0,
        'universal': 1.0,
    }
    for prefix in ('muscle', 'weight', 'height', 'cup', 'firmness'):
        factors[f'average{prefix}'] = 1.0 - factors[f'max{prefix}'] - factors[f'min{prefix}']
    return factors


def _morph_profiles(header, data, base):
    profiles = [array.array('f', base) for _ in range(3)]
    factors_by_profile = [_shape_factors(value) for value in (0.35, 0.5, 0.65)]
    vertex_count = header['vertex_count']

    for target in header.get('targets', []):
        weights = []
        for factors in factors_by_profile:
            weight = 1.0
            for name in target.get('factor_values', []):
                weight *= factors.get(name, 0.0)
                if weight < 0.001:
                    weight = 0.0
                    break
            weights.append(weight)
        if not any(weights):
            continue

        indices, _ = _descriptor_bytes(data, target.get('indices'), 'I', 'morph indices')
        deltas, _ = _descriptor_bytes(data, target.get('deltas'), 'f', 'morph deltas')
        count = target.get('count')
        if not isinstance(count, int) or count < 0 or count > len(indices) or len(deltas) != count * 3:
            raise ValueError('Model pack has an invalid morph target.')
        for item in range(count):
            vertex = indices[item]
            if vertex >= vertex_count:
                raise ValueError('Morph target references a vertex outside the mesh.')
            offset = vertex * 3
            delta_offset = item * 3
            for axis in range(3):
                delta = deltas[delta_offset + axis]
                for profile, weight in zip(profiles, weights):
                    if weight:
                        profile[offset + axis] += delta * weight
    return profiles


def _average_joint(vertices, indices, name):
    if not indices:
        raise ValueError(f'MakeHuman rig joint has no vertices: {name}')
    x = y = z = 0.0
    count = 0
    for index in indices:
        offset = index * 3
        if offset + 2 >= len(vertices):
            raise ValueError(f'MakeHuman rig joint references an invalid vertex: {name}')
        x += vertices[offset]
        y += vertices[offset + 1]
        z += vertices[offset + 2]
        count += 1
    return [x / count, y / count, z / count]


def prepare(source_path, output_path):
    header, data = _read_source(source_path)
    vertex_count = header.get('vertex_count')
    if not isinstance(vertex_count, int) or vertex_count <= 0:
        raise ValueError('Model pack has an invalid vertex count.')

    base, _ = _descriptor_bytes(data, header.get('base_vertices'), 'f', 'base vertices')
    uvs, uvs_bytes = _descriptor_bytes(data, header.get('uvs'), 'f', 'UV coordinates')
    indices, indices_bytes = _descriptor_bytes(data, header.get('base_indices'), 'I', 'mesh indices')
    skin_indices, skin_indices_bytes = _descriptor_bytes(data, header.get('skin_indices'), 'H', 'skin indices')
    skin_weights, skin_weights_bytes = _descriptor_bytes(data, header.get('skin_weights'), 'f', 'skin weights')
    if len(base) != vertex_count * 3 or len(uvs) != vertex_count * 2:
        raise ValueError('Model pack vertex or UV count does not match the mesh.')
    if len(skin_indices) != vertex_count * 4 or len(skin_weights) != vertex_count * 4:
        raise ValueError('Model pack skin data does not contain four influences per vertex.')

    profiles = _morph_profiles(header, data, base)
    base, muscle_low, muscle_high = profiles
    bones = []
    for bone in header.get('bones', []):
        head_name = bone.get('head_joint')
        tail_name = bone.get('tail_joint')
        bones.append({
            'name': bone['name'],
            'parent': bone.get('parent'),
            'head': _average_joint(base, header.get('joints', {}).get(head_name), head_name),
            'tail': _average_joint(base, header.get('joints', {}).get(tail_name), tail_name),
        })
    if not bones:
        raise ValueError('Model pack does not contain a skeleton.')
    if max(skin_indices, default=0) >= len(bones):
        raise ValueError('Model pack skin weights reference a missing bone.')

    low_delta = array.array('f', (low - normal for low, normal in zip(muscle_low, base)))
    high_delta = array.array('f', (high - normal for high, normal in zip(muscle_high, base)))
    arrays = [
        ('vertices', base, 'f'),
        ('muscle_low_delta', low_delta, 'f'),
        ('muscle_high_delta', high_delta, 'f'),
        ('uvs', uvs, 'f'),
        ('indices', indices, 'I'),
        ('skin_indices', skin_indices, 'H'),
        ('skin_weights', skin_weights, 'f'),
    ]

    blocks = []
    descriptors = {}
    offset = 0
    for name, values, typecode in arrays:
        item_size = array.array(typecode).itemsize
        padding = (item_size - offset % item_size) % item_size
        if padding:
            blocks.append(bytes(padding))
            offset += padding
        if struct.pack('=I', 1) != struct.pack('<I', 1):
            values.byteswap()
        block = values.tobytes()
        descriptors[name] = {'offset': offset, 'length': len(values)}
        blocks.append(block)
        offset += len(block)

    bounds = {
        'min_y': min(base[1::3]),
        'max_y': max(base[1::3]),
    }
    compact_header = {
        'version': 1,
        'vertex_count': vertex_count,
        'arrays': descriptors,
        'bones': bones,
        'bounds': bounds,
        'muscle_range': [0.35, 0.5, 0.65],
    }
    header_bytes = json.dumps(compact_header, separators=(',', ':'), ensure_ascii=True).encode()
    prefix = OUTPUT_MAGIC + struct.pack('<I', len(header_bytes)) + header_bytes
    prefix += bytes((4 - len(prefix) % 4) % 4)
    packed = prefix + b''.join(blocks)
    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(gzip.compress(packed, compresslevel=9, mtime=0))
    return output.stat().st_size


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', help='Path to the licensed VNMHJS02 .bin.gz source pack')
    parser.add_argument('output', help='Path for the compact PoseWear .pw3d.gz asset')
    args = parser.parse_args()
    size = prepare(args.source, args.output)
    print(f'Prepared compact PoseWear model: {args.output} ({size:,} bytes)')


if __name__ == '__main__':
    main()
