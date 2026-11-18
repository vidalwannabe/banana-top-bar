import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {isCancelled, readFirst, readText, systemCall} from './util.js';

// Facts for the About dialog, all read asynchronously. Every getter resolves
// to a string or null (unknown); none of them throws except on cancellation.

export async function getHostInfo(cancellable) {
    const props = await systemCall('org.freedesktop.hostname1', '/org/freedesktop/hostname1',
        'org.freedesktop.DBus.Properties', 'GetAll',
        new GLib.Variant('(s)', ['org.freedesktop.hostname1']), cancellable);
    // Read only string properties: unpacking everything would warn about the
    // 64-bit OperatingSystemSupportEnd value.
    const dict = props?.get_child_value(0) ?? null;
    const p = new Proxy({}, {
        get: (_t, key) => {
            const v = dict?.lookup_value(key, new GLib.VariantType('s'));
            return v ? v.unpack() : '';
        },
    });
    const vendor = (p.HardwareVendor ?? '').trim();
    let model = (p.HardwareModel ?? '').trim();
    if (vendor && model && !model.toLowerCase().startsWith(vendor.toLowerCase()))
        model = `${vendor} ${model}`;
    return {
        name: p.PrettyHostname || p.Hostname || GLib.get_host_name(),
        model: model || null,
        kernel: p.KernelRelease ? `${p.KernelName || 'Linux'} ${p.KernelRelease}` : null,
        os: p.OperatingSystemPrettyName || null,
        iconName: p.IconName || null,
    };
}

export async function getOsName(cancellable) {
    const text = await readFirst(['/etc/os-release', '/usr/lib/os-release'], cancellable);
    if (!text)
        return null;
    const fields = {};
    for (const line of text.split('\n')) {
        const m = line.match(/^([A-Z_]+)=(.*)$/);
        if (m)
            fields[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2').replace(/\\(.)/g, '$1');
    }
    if (fields.PRETTY_NAME)
        return fields.PRETTY_NAME;
    return [fields.NAME, fields.VERSION ?? fields.VERSION_ID].filter(Boolean).join(' ') || null;
}

export async function getKernel(cancellable) {
    const release = await readText('/proc/sys/kernel/osrelease', cancellable);
    return release ? `Linux ${release.trim()}` : null;
}

function tidyHardwareName(name) {
    return name
        .replace(/\((R|TM|tm|r)\)|®|™/g, '')
        .replace(/\s+(CPU|Processor)\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function tidyGpuName(name) {
    return tidyHardwareName(tidyHardwareName(name)
        .replace(/^Advanced Micro Devices, Inc\.\s*(\[AMD\/ATI\])?/, 'AMD')
        .replace(/^Intel Corporation/, 'Intel')
        .replace(/^NVIDIA Corporation/, 'NVIDIA'));
}

export async function getProcessor(cancellable) {
    const text = await readText('/proc/cpuinfo', cancellable);
    if (!text)
        return null;
    const model = text.match(/^(?:model name|Model|Hardware|cpu model)\s*:\s*(.+)$/m)?.[1];
    const count = (text.match(/^processor\s*:/gm) ?? []).length;
    if (!model)
        return null;
    const name = tidyHardwareName(model);
    return count > 1 ? `${name} × ${count}` : name;
}

export async function getMemory(cancellable) {
    const text = await readText('/proc/meminfo', cancellable);
    const kb = Number(text?.match(/^MemTotal:\s*(\d+)\s*kB/m)?.[1]);
    if (!kb)
        return null;
    return GLib.format_size_full(kb * 1024, GLib.FormatSizeFlags.IEC_UNITS);
}

// Graphics: switcheroo-control names every GPU (as GNOME Settings does);
// otherwise look the DRM cards' PCI ids up in pci.ids; otherwise the driver.
export async function getGraphics(cancellable) {
    const reply = await systemCall('net.hadess.SwitcherooControl', '/net/hadess/SwitcherooControl',
        'org.freedesktop.DBus.Properties', 'Get',
        new GLib.Variant('(ss)', ['net.hadess.SwitcherooControl', 'GPUs']), cancellable);
    let gpus = [];
    try {
        gpus = (reply?.recursiveUnpack()?.[0] ?? []).filter(g => typeof g?.Name === 'string');
    } catch {}
    if (gpus.length) {
        gpus.sort((a, b) => Number(b.Default ?? false) - Number(a.Default ?? false));
        return [...new Set(gpus.map(g => tidyGpuName(g.Name)))].join(' / ');
    }
    return getGraphicsFromSysfs(cancellable);
}

async function listDrmCards(cancellable) {
    const dir = Gio.File.new_for_path('/sys/class/drm');
    const cards = [];
    try {
        const enumerator = await dir.enumerate_children_async('standard::name',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);
        for (;;) {
            // eslint-disable-next-line no-await-in-loop
            const infos = await enumerator.next_files_async(32, GLib.PRIORITY_DEFAULT, cancellable);
            if (infos.length === 0)
                break;
            for (const info of infos) {
                if (/^card\d+$/.test(info.get_name()))
                    cards.push(info.get_name());
            }
        }
        enumerator.close_async(GLib.PRIORITY_DEFAULT, null, null);
    } catch (e) {
        if (isCancelled(e))
            throw e;
    }
    return cards.sort();
}

function lookupPciName(ids, vendor, device) {
    const vendorAt = ids.search(new RegExp(`^${vendor}  `, 'm'));
    if (vendorAt < 0)
        return null;
    const vendorEnd = ids.indexOf('\n', vendorAt);
    const vendorName = ids.slice(vendorAt + vendor.length + 2, vendorEnd).trim();
    // The vendor's devices follow, one per line starting with a tab, until
    // the next line that does not start with a tab.
    const rest = ids.slice(vendorEnd + 1);
    const end = rest.search(/^[^\t#\n]/m);
    const block = end < 0 ? rest : rest.slice(0, end);
    const deviceName = block.match(new RegExp(`^\\t${device}  (.+)$`, 'm'))?.[1]?.trim();
    return deviceName ? tidyGpuName(`${vendorName} ${deviceName}`) : null;
}

async function getGraphicsFromSysfs(cancellable) {
    const cards = await listDrmCards(cancellable);
    if (!cards.length)
        return null;
    let ids;
    const names = [];
    for (const card of cards) {
        const base = `/sys/class/drm/${card}/device`;
        // eslint-disable-next-line no-await-in-loop
        const uevent = await readText(`${base}/uevent`, cancellable);
        if (!uevent)
            continue;
        const driver = uevent.match(/^DRIVER=(.+)$/m)?.[1] ?? null;
        const pciId = uevent.match(/^PCI_ID=([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4})$/m);
        let name = null;
        if (pciId) {
            // eslint-disable-next-line no-await-in-loop
            ids ??= await readFirst(['/usr/share/hwdata/pci.ids', '/usr/share/misc/pci.ids'],
                cancellable) ?? '';
            name = lookupPciName(ids, pciId[1].toLowerCase(), pciId[2].toLowerCase());
        }
        name = tidyHardwareName(name ?? driver ?? '');
        if (name && !names.includes(name))
            names.push(name);
    }
    return names.join(' / ') || null;
}
