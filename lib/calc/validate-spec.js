'use strict';

const SUPPORTED_TOPOLOGIES = ['buck', 'boost', 'ldo', 'rectifier', 'halfbridge'];

/**
 * Shared machine-enforceable specification validator used across calc, generate, audit, and revise.
 * Throws a clear, itemized error on missing or physically inconsistent specs.
 */
function validatePowerSpec(spec) {
  const errors = [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('Invalid spec: expected a JSON object');
  }

  const topo = String(spec.topology || '').toLowerCase();
  if (!SUPPORTED_TOPOLOGIES.includes(topo)) {
    errors.push(`spec.topology 必须是 ${SUPPORTED_TOPOLOGIES.join(' | ')} 之一（当前: ${JSON.stringify(spec.topology)}）`);
  }

  const checkPos = (key, val, required = false) => {
    if (val == null || val === '') {
      if (required) errors.push(`缺少必填正数参数: ${key}`);
      return;
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) {
      errors.push(`参数 ${key} 必须为正数（当前: ${JSON.stringify(val)}）`);
    }
  };

  if (spec.layers != null) {
    const lyr = Number(spec.layers);
    if (![2, 4, 6].includes(lyr)) errors.push(`layers 必须为 2 / 4 / 6（当前: ${spec.layers}）`);
  }
  if (spec.copperOz != null) {
    const oz = Number(spec.copperOz);
    if (!Number.isFinite(oz) || oz < 0.5 || oz > 6) errors.push(`copperOz 超出合理范围 0.5~6oz（当前: ${spec.copperOz}）`);
  }
  if (spec.taMaxC != null) {
    const ta = Number(spec.taMaxC);
    if (!Number.isFinite(ta) || ta < -40 || ta > 125) errors.push(`taMaxC 超出合理范围 -40~125°C（当前: ${spec.taMaxC}）`);
  }

  for (const partKey of ['ic', 'postLdoIc', 'driverIc', 'mosfet', 'diode', 'bridge']) {
    const p = spec[partKey];
    if (!p) continue;
    const cid = typeof p === 'string' ? p.trim().toUpperCase() : String(p.supplierId || '').trim().toUpperCase();
    if (/^C99\d*/.test(cid)) {
      errors.push(`spec.${partKey} 严禁使用 C99 社区伪编号（当前: ${cid}）`);
    }
  }

  if (topo === 'buck' || topo === 'boost' || topo === 'ldo') {
    checkPos('iout', spec.iout, false);
    checkPos('vout', spec.vout, false);
    checkPos('vinMin', spec.vinMin, false);
    checkPos('vinNom', spec.vinNom ?? spec.vin, false);
    checkPos('vinMax', spec.vinMax, false);
    const vNom = Number(spec.vinNom ?? spec.vin ?? (topo === 'buck' ? 12 : 5));
    const vMin = Number(spec.vinMin ?? vNom * (topo === 'ldo' ? 0.92 : 0.85));
    const vMax = Number(spec.vinMax ?? vNom * (topo === 'ldo' ? 1.08 : 1.15));
    const vout = Number(spec.vout ?? (topo === 'boost' ? 12 : topo === 'ldo' ? 3.3 : 5));
    if (Number.isFinite(vMin) && Number.isFinite(vNom) && Number.isFinite(vMax)) {
      if (vMin > vNom || vNom > vMax) {
        errors.push(`输入电压范围不合法：需满足 vinMin (${vMin}V) ≤ vinNom (${vNom}V) ≤ vinMax (${vMax}V)`);
      }
    }
    if (topo === 'buck' && Number.isFinite(vMin) && Number.isFinite(vout) && vMin <= vout) {
      errors.push(`Buck 拓扑要求 vinMin (${vMin}V) > vout (${vout}V)`);
    }
    if (topo === 'boost' && Number.isFinite(vMax) && Number.isFinite(vout) && vout <= vMax) {
      errors.push(`Boost 拓扑要求 vout (${vout}V) > vinMax (${vMax}V)`);
    }
    if (topo === 'buck' && spec.postLdoVout != null) {
      checkPos('postLdoVout', spec.postLdoVout, true);
      if (Number(spec.postLdoVout) >= vout) {
        errors.push(`后级 LDO 输出 postLdoVout (${spec.postLdoVout}V) 必须低于 Buck 主输出 vout (${vout}V)`);
      }
      if (spec.postLdoIout != null && spec.postLdoIout !== '') {
        checkPos('postLdoIout', spec.postLdoIout, true);
      }
    }
  } else if (topo === 'rectifier') {
    checkPos('vacRmsMin', spec.vacRmsMin, false);
    checkPos('vacRmsNom', spec.vacRmsNom ?? spec.vacRms, false);
    checkPos('vacRmsMax', spec.vacRmsMax, false);
    checkPos('iout', spec.iout, false);
    const vNom = Number(spec.vacRmsNom ?? spec.vacRms ?? 9);
    const vMin = Number(spec.vacRmsMin ?? vNom * 0.9);
    const vMax = Number(spec.vacRmsMax ?? vNom * 1.1);
    if (vMin > vNom || vNom > vMax) {
      errors.push(`交流输入电压范围不合法：需满足 vacRmsMin (${vMin}V) ≤ vacRmsNom (${vNom}V) ≤ vacRmsMax (${vMax}V)`);
    }
  } else if (topo === 'halfbridge') {
    checkPos('vbusMin', spec.vbusMin, false);
    checkPos('vbusNom', spec.vbusNom ?? spec.vinNom, false);
    checkPos('vbusMax', spec.vbusMax, false);
    checkPos('iout', spec.iout, false);
    checkPos('fswKHz', spec.fswKHz, false);
    const vNom = Number(spec.vbusNom ?? spec.vinNom ?? 80);
    const vMin = Number(spec.vbusMin ?? Math.min(48, vNom * 0.6));
    const vMax = Number(spec.vbusMax ?? Math.max(vNom * 1.05, vNom));
    if (vMin > vNom || vNom > vMax) {
      errors.push(`半桥母线电压范围不合法：需满足 vbusMin (${vMin}V) ≤ vbusNom (${vNom}V) ≤ vbusMax (${vMax}V)`);
    }
  }

  if (errors.length) {
    throw new Error(`Spec validation failed:\n - ${errors.join('\n - ')}`);
  }
  return true;
}

module.exports = { validatePowerSpec, SUPPORTED_TOPOLOGIES };
