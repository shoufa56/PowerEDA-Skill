'use strict';

/**
 * Pre-Fabrication Safety Review — Topology-Specific First-Board Bring-Up & Safety Test Plan Generator.
 *
 * Generates a structured 9-stage commissioning test plan:
 *   1. Pre-power short-circuit check
 *   2. Component polarity & orientation check
 *   3. Current-limited power-up
 *   4. No-load & full-load regulation/ripple test
 *   5. Startup & shutdown waveform check
 *   6. Steady-state thermal rise test
 *   7. Overcurrent & short-circuit protection test
 *   8. Overvoltage protection test
 *   9. Insulation & Hi-Pot / withstand voltage test (with mandatory equipment, conditions & HV safety warnings!)
 *
 * Every test item defaults to `status: "NOT_EXECUTED"` — NEVER marked PASS before real lab execution!
 */

function buildBringUpTestPlan({ spec, calc, safetyProfile = {} }) {
  const topology = calc?.topology || spec?.topology || 'buck';
  const vInNom = topology === 'halfbridge' ? Number(spec.vbusNom || 80)
    : topology === 'rectifier' ? Number(spec.vacRmsNom || 7.5)
      : Number(spec.vinNom || 12);
  const vInMax = topology === 'halfbridge' ? Number(spec.vbusMax || 84)
    : topology === 'rectifier' ? Number(spec.vacRmsMax || 8.2)
      : Number(spec.vinMax || 15);
  const vOut = Number(spec.vout || spec.regulatedVout || (topology === 'halfbridge' ? spec.vbusNom : 5));
  const iOut = Number(spec.iout || 2);
  const isHv = vInMax > 42.4 || topology === 'halfbridge' || topology === 'rectifier' || Boolean(safetyProfile.isolated);

  const steps = [
    {
      step: 1,
      stage: '上电前短路检查',
      status: 'NOT_EXECUTED',
      objective: '排除焊锡桥接、反贴器件或层间短路，防止首次通电炸板。',
      procedure: topology === 'halfbridge'
        ? '断电状态下用万用表二极管/电阻档依次测量：VBUS↔PGND、SW↔PGND、VBUS↔SW、VCC_12V↔GND、Q1/Q2 栅源极(G-S)电阻（应约 10kΩ）、GND↔PGND 经 R13(0Ω)导通。'
        : `断电状态下用万用表电阻/二极管档依次测量：输入端(VIN/AC)对 GND、输出端(${vOut}V${spec.postLdoVout ? ` 与 ${spec.postLdoVout}V` : ''})对 GND、SW 对 GND/VIN，确认无死短路（阻值正常充放电）。`,
      passCriteria: '所有电源轨对地无短路，二极管档正向压降正常。',
      equipment: ['数字万用表'],
    },
    {
      step: 2,
      stage: '器件极性与方向核对',
      status: 'NOT_EXECUTED',
      objective: '核对所有极性器件贴装/手焊方向与 1 脚圆点。',
      procedure: topology === 'halfbridge'
        ? '目检/放大镜核对：输入输出功率端子的正负极和回流连接、电解电容 C1/C2 负白边、D1(US1M)/D2/D3/D4(SMCJ85A) 阴极白杠、U1(EG2106) 1 脚圆点、Q1/Q2 TO-220 散热片绝缘导热垫与绝缘粒装配完好。'
        : '目检/放大镜核对：输入/输出端子丝印极性、TVS/肖特基阴极白杠、主控 IC 1 脚圆点、防反接 P-MOS/LDO 引脚顺序与指示 LED 方向。',
      passCriteria: '100% 极性器件与原理图/位号图一致，高压散热片与金属背板完全电气绝缘。',
      equipment: ['放大镜/显微镜', 'BOM 与位号图'],
    },
    {
      step: 3,
      stage: '限流低压上电',
      status: 'NOT_EXECUTED',
      objective: '在可控能量下验证静态电流、基准与驱动电源正常。',
      procedure: topology === 'halfbridge'
        ? '先断开高压 VBUS！仅给控制端 J3 接入 12V（限流 100mA），确认静态电流正常、绿灯 LED1 点亮，用示波器确认 HIN/LIN 无输入时 HO/LO 均为低电平；再接入低压 VBUS=12V（限流 0.5A）发低占空比 PWM（死区 ≥ 600ns）验证自举与半桥切换，确认无异常后再逐级升压至 48V→80V。'
        : `可调直流电源设定为 ${vInNom}V（交流整流板接隔离调压器），限流设为 ${Math.max(0.1, Math.min(0.5, Number((iOut * 0.2).toFixed(2))))}A，空载上电观察静态电流与输出电压。`,
      passCriteria: '无异常大电流拉低电源、无发烫器件、空载输出电压误差在 ±2% 以内。',
      equipment: ['限流可调直流电源（或隔离调压器）', '数字万用表'],
    },
    {
      step: 4,
      stage: '空载与满载稳态测试',
      status: 'NOT_EXECUTED',
      objective: '验证全负载范围内输出稳压精度、效率与纹波。',
      procedure: `按 0% → 25% → 50% → 75% → 100%（${iOut}A）阶梯加载，在最低/标称/最高输入电压下记录输出电压、输入/输出电流、效率与 20MHz 带宽短地弹簧测得的输出纹波。`,
      passCriteria: `满载 ${iOut}A 稳定运行，输出电压与纹波满足设计指标，无异常啸叫或振荡。`,
      equipment: ['电子负载（或功率电阻负载）', '示波器（短地弹簧探头）', '功率计/双万用表'],
    },
    {
      step: 5,
      stage: '启动、关断与关键开关波形测试',
      status: 'NOT_EXECUTED',
      objective: '核验软启动单调性、关断过冲、UVLO 启停及死区安全。',
      procedure: topology === 'halfbridge'
        ? '用高压差分探头同步捕捉上管 VGS、下管 VGS 与 SW 节点波形，核对上下管硬件死区时间（≥ 600ns）、SW 关断尖峰（< 120V）及无米勒误导通。'
        : '用示波器捕捉输入上电/掉电瞬间 VOUT 上升单调性、过冲幅度、SW 开关振铃尖峰（须低于 IC 绝对耐压）及硬件 UVLO 启停阈值。',
      passCriteria: '启动无严重过冲或回勾，开关尖峰留足 ≥ 20% 耐压裕量，半桥无直通风险。',
      equipment: ['数字示波器', isHv ? '高压差分探头 + 电流探头' : '10× 无源探头（短地弹簧）'],
    },
    {
      step: 6,
      stage: '多工况稳态温升测试',
      status: 'NOT_EXECUTED',
      objective: '用真实温度验证热安全矩阵估算，排除局部热点。',
      procedure: `在满载 ${iOut}A 及最恶劣输入电压下连续烤机 30~60 分钟至热稳态（如为半桥必须装好目标散热器），用红外热像仪/热电偶记录主控 IC / MOSFET / 电感 / 采样电阻 / 电解电容 / 功率端子与铜皮最高温度，并换算至最高环境温度 ${spec.taMaxC ?? 50}°C。`,
      passCriteria: '换算至最高环温下：半导体估算结温 ≤ 105°C，电感/铜皮 ≤ 95°C，电解电容温升受控。',
      equipment: ['红外热像仪', 'K 型热电偶温度记录仪'],
    },
    {
      step: 7,
      stage: '过流（OCP）与输出短路保护测试',
      status: 'NOT_EXECUTED',
      objective: '验证单点过流与输出硬短路时保护可靠动作且不炸板。',
      procedure: '逐步拉升电子负载电流至限流点记录 OCP 动作阈值与保护模式（恒流/打嗝/熔断）；随后在限流保护条件下执行输出端短路测试与恢复测试。',
      passCriteria: '过流/短路保护可靠触发，无铜箔烧毁、器件冒烟或不可控热失控。',
      equipment: ['可编程电子负载', '示波器 + 电流探头', '防护护目镜'],
    },
    {
      step: 8,
      stage: '过压保护（OVP / TVS）验证',
      status: 'NOT_EXECUTED',
      objective: '验证输入过压/浪涌钳位与输出反馈异常边界安全。',
      procedure: '在受控限流源下验证输入电压上拉至最高工作电压的稳定性（不可盲目施加无保护破坏性高压）；如需验证 TVS 钳位或输出 OVP，须使用带限流/能量限制的浪涌测试装置单独验证。',
      passCriteria: '最高工作电压下无误钳位发热；保护动作时被保护器件端电压低于其绝对耐压上限。',
      equipment: ['可调直流电源', '示波器（必要时配浪涌发生器）'],
    },
    {
      step: 9,
      stage: '绝缘电阻与耐压（Hi-Pot）测试',
      status: 'NOT_EXECUTED',
      applicable: isHv,
      objective: isHv
        ? '验证高压导体之间及带电体对金属散热器/外壳/二次侧的绝缘强度。'
        : '本板为低压非隔离 SELV 直流电路（≤ 42.4Vpk），通常无需高压 Hi-Pot 耐压试验（仅核对板面无漏电即可）。',
      procedure: isHv
        ? '先断开跨隔离带敏感低压半导体或按标准短接一次侧/二次侧端子；先用 500V DC 兆欧表测绝缘电阻（≥ 100MΩ），再按目标安规标准要求使用耐压测试仪施加对应测试电压（如基本绝缘/加强绝缘测试电压，漏电流上限 1~5mA，保持 60s 或产线 1s 复测）。'
        : '不适用高压耐压测试；常规用万用表确认隔离禁布区及安装孔对电源轨开路即可。',
      passCriteria: isHv ? '无击穿、无飞弧、漏电流低于设定限值且绝缘电阻达标。' : 'N/A（低压非隔离直流电路）。',
      equipment: isHv ? ['安规耐压测试仪（Hi-Pot Tester）', '数字兆欧表（500V/1000V）', '高压绝缘垫与急停隔离操作台'] : ['数字万用表'],
      safetyWarning: isHv
        ? '⚠️ 高压危险警告：耐压与高压母线测试存在致命电击与电弧伤害风险！必须由受训人员在绝缘台面上使用带隔离变压器/高压差分探头及急停保护的专用设备操作，严禁单手以外双点触碰电路，严禁将普通示波器接地夹直接夹在浮地高压节点（SW/VBUS/AC）上！'
        : null,
    },
  ];

  return {
    topology,
    isHighVoltage: isHv,
    note: '所有首板测试项目均为未执行状态（NOT_EXECUTED），禁止在未完成实板测试前宣称已通过安规或满载验证。',
    steps,
  };
}

module.exports = { buildBringUpTestPlan };
