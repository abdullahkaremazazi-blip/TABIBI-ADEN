// Seed data (DEMO). Real clinic data must replace this before public launch.
// Enrichment (bio/qualifications/address/schedule) is generated per specialty
// to keep this file maintainable; `phone` numbers are fictional 77xxxxxxx.
"use strict";

const SLOT_MORNING = ["09:00 ص", "10:00 ص", "11:00 ص", "12:00 م"];
const SLOT_EVENING = ["04:00 م", "05:00 م", "06:00 م", "07:00 م", "08:00 م"];
const SLOT_FULL = [...SLOT_MORNING, ...SLOT_EVENING];
// JS weekdays: 0=Sun ... 4=Thu, 5=Fri, 6=Sat (Yemen weekend Fri/Sat for most clinics)
const WD_SUN_THU = [0, 1, 2, 3, 4];
const WD_SUN_WED_SAT = [0, 1, 2, 3, 6];

const SPEC_INFO = {
  "أمراض باطنية": { bio: "تشخيص وعلاج الأمراض الباطنة المزمنة والحادة، ومتابعة دورية لمرضى السكري والضغط والغدة الدرقية.", qual: "بكالوريوس طب وجراحة — جامعة عدن، ماجستير أمراض باطنية", slots: SLOT_FULL, days: WD_SUN_THU },
  "طب أطفال": { bio: "رعاية الأطفال من حديثي الولادة حتى المراهقة: متابعة نمو، تطعيمات، وعلاج أمراض الجهاز التنفسي والهضمي.", qual: "بكالوريوس طب — جامعة عدن، دبلوم طب أطفال", slots: SLOT_FULL, days: WD_SUN_WED_SAT },
  "نساء وولادة": { bio: "متابعة الحمل والولادة الطبيعية والقيصرية، ورعاية صحة المرأة والكشف المبكر.", qual: "بكالوريوس طب — جامعة صنعاء، ماجستير نساء وولادة", slots: SLOT_FULL, days: WD_SUN_THU },
  "طب أسنان": { bio: "علاج وتركيب الأسنان، الحشوات، الخلع، وتنظيف وتبييض الأسنان بأحدث الأجهزة.", qual: "بكالوريوس طب أسنان — جامعة عدن", slots: SLOT_EVENING, days: WD_SUN_WED_SAT },
  "أمراض جلدية": { bio: "علاج أمراض الجلد والشعر والأظافر، وحب الشباب والبهاق والصدفية، وجلسات ليزر وتجميلية.", qual: "بكالوريوس طب — جامعة عدن، دبلوم جلدية وتجميل", slots: SLOT_EVENING, days: WD_SUN_THU },
  "أمراض قلب": { bio: "تشخيص أمراض القلب والضغط وإجراء تخطيط القلب والإيكو ومتابعة مرضى القلب المزمنين.", qual: "بكالوريوس طب — جامعة عدن، ماجستير أمراض قلب", slots: SLOT_MORNING, days: WD_SUN_THU },
  "طب عيون": { bio: "فحص النظر وقياس الجلوكوما وعلاج التهابات العين ومتابعة ما بعد عمليات المياه البيضاء.", qual: "بكالوريوس طب وجراحة — جامعة عدن، دبلوم طب وجراحة العيون", slots: SLOT_FULL, days: WD_SUN_THU },
  "عظام ومفاصل": { bio: "علاج آلام الظهر والمفاصل والكسور وإصابات الملاعب، ومتابعة ما بعد العمليات.", qual: "بكالوريوس طب — جامعة صنعاء، ماجستير جراحة العظام", slots: SLOT_FULL, days: WD_SUN_WED_SAT },
  "أنف وأذن وحنجرة": { bio: "علاج التهابات الأنف والأذن والحنجرة والجيوب الأنفية بالمنظار، وعمليات اللوز واللحمية.", qual: "بكالوريوس طب — جامعة عدن، دبلوم أنف وأذن وحنجرة", slots: SLOT_EVENING, days: WD_SUN_THU },
  "مخ وأعصاب": { bio: "تشخيص الصداع المزمن والصرع والدوخة وأمراض الأعصاب الطرفية ومتابعة الحالات المزمنة.", qual: "بكالوريوس طب — جامعة عدن، ماجستير مخ وأعصاب", slots: SLOT_MORNING, days: WD_SUN_THU },
};

const BASE = [
  { name: "د. محمد عبدالله السقاف", spec: "أمراض باطنية", gender: "m", area: "المنصورة", clinic: "عيادة السقاف الطبية", rating: 4.8, reviews: 214, fee: 15000, exp: 14, hours: "9ص – 9م", tags: ["سكر وضغط", "جهاز هضمي"] },
  { name: "د. أمل خالد باوزير", spec: "طب أطفال", gender: "f", area: "خورمكسر", clinic: "مركز الطفل الصحي", rating: 4.9, reviews: 327, fee: 12000, exp: 11, hours: "8ص – 8م", tags: ["حديثو الولادة", "تطعيمات"] },
  { name: "د. سارة أحمد العمودي", spec: "نساء وولادة", gender: "f", area: "المعلا", clinic: "مركز العمودي للنساء والولادة", rating: 4.9, reviews: 401, fee: 20000, exp: 16, hours: "9ص – 1ظ / 4ع – 9م", tags: ["متابعة حمل", "سونار"], featured: true },
  { name: "د. عمر فاروق الحداد", spec: "طب أسنان", gender: "m", area: "كريتر", clinic: "عيادات الحداد لطب الأسنان", rating: 4.7, reviews: 189, fee: 18000, exp: 9, hours: "10ص – 8م", tags: ["زراعة أسنان", "تقويم"] },
  { name: "د. ليلى حسن الشيباني", spec: "أمراض جلدية", gender: "f", area: "المنصورة", clinic: "عيادة الشيباني الجلدية", rating: 4.8, reviews: 156, fee: 15000, exp: 10, hours: "4ع – 9م", tags: ["حب شباب", "ليزر"] },
  { name: "د. يوسف علي باحميش", spec: "أمراض قلب", gender: "m", area: "خورمكسر", clinic: "مركز باحميش للقلب", rating: 4.9, reviews: 268, fee: 25000, exp: 18, hours: "9ص – 5م", tags: ["تخطيط قلب", "ضغط الدم"], featured: true },
  { name: "د. مريم سالم بلفقيه", spec: "طب عيون", gender: "f", area: "التواهي", clinic: "مركز بلفقيه لطب العيون", rating: 4.6, reviews: 132, fee: 14000, exp: 8, hours: "9ص – 8م", tags: ["مياه بيضاء", "قياس نظر"] },
  { name: "د. خالد إبراهيم المفلحي", spec: "عظام ومفاصل", gender: "m", area: "الشيخ عثمان", clinic: "عيادة المفلحي للعظام", rating: 4.7, reviews: 203, fee: 16000, exp: 13, hours: "8ص – 9م", tags: ["آلام الظهر", "إصابات رياضية"] },
  { name: "د. نور الدين عبدالرزاق", spec: "أنف وأذن وحنجرة", gender: "m", area: "دار سعد", clinic: "مجمع النور الطبي", rating: 4.5, reviews: 98, fee: 13000, exp: 7, hours: "4ع – 10م", tags: ["جيوب أنفية", "منظار"] },
  { name: "د. رنا فؤاد القعيطي", spec: "أمراض باطنية", gender: "f", area: "البريقة", clinic: "عيادة القعيطي الطبية", rating: 4.6, reviews: 121, fee: 12000, exp: 6, hours: "9ص – 8م", tags: ["غدة درقية", "أنيميا"] },
  { name: "د. سامح ناصر باجابر", spec: "مخ وأعصاب", gender: "m", area: "المنصورة", clinic: "مركز باجابر للأعصاب", rating: 4.8, reviews: 176, fee: 22000, exp: 15, hours: "9ص – 2ظ", tags: ["صداع مزمن", "صرع"] },
  { name: "د. هبة وليد السعدي", spec: "طب أطفال", gender: "f", area: "الشيخ عثمان", clinic: "عيادة السعدي للأطفال", rating: 4.7, reviews: 244, fee: 11000, exp: 9, hours: "8ص – 8م", tags: ["نمو الأطفال", "تغذية"] },
  { name: "د. طارق عبدالله العولقي", spec: "نساء وولادة", gender: "m", area: "دار سعد", clinic: "مستوصف العولقي التخصصي", rating: 4.5, reviews: 167, fee: 17000, exp: 12, hours: "9ص – 9م", tags: ["ولادة طبيعية", "قيصرية"] },
  { name: "د. منى قاسم باحشوان", spec: "طب أسنان", gender: "f", area: "خورمكسر", clinic: "عيادات باحشوان لطب الأسنان", rating: 4.8, reviews: 290, fee: 16000, exp: 12, hours: "10ص – 9م", tags: ["تركيبات", "تبييض"], featured: true },
  { name: "د. هشام محمد الزامكي", spec: "أمراض قلب", gender: "m", area: "كريتر", clinic: "عيادة الزامكي للقلب", rating: 4.6, reviews: 143, fee: 21000, exp: 11, hours: "4ع – 9م", tags: ["إيكو", "كشف شامل"] },
  { name: "د. أروى جلال النجار", spec: "أمراض جلدية", gender: "f", area: "المعلا", clinic: "مركز النجار للجلدية والتجميل", rating: 4.7, reviews: 178, fee: 15000, exp: 8, hours: "9ص – 8م", tags: ["تساقط شعر", "حقن"] },
];

const PROC = {
  "أمراض باطنية": "باقة فحوصات أولية شاملة", "طب أطفال": "جلسة تطعيم ومتابعة نمو", "نساء وولادة": "سونار حمل تفصيلي",
  "طب أسنان": "تنظيف وتلميع أسنان", "أمراض جلدية": "جلسة ليزر وعناية بالبشرة", "أمراض قلب": "تخطيط قلب مع إيكو",
  "طب عيون": "فحص نظر شامل وقياس ضغط العين", "عظام ومفاصل": "جلسة علاج طبيعي أولى", "أنف وأذن وحنجرة": "منظار أنف وحنجرة",
  "مخ وأعصاب": "تقييم أعصاب شامل",
};
function teleForIndex(i) { return i % 4 === 0 ? ["video", "phone"] : (i % 4 === 1 ? ["phone"] : (i % 4 === 2 ? ["video"] : [])); }
function defaultServices(spec, fee) {
  return [
    { name: "كشفية أولى وفحص شامل", price: fee, duration: 30 },
    { name: "مراجعة ومتابعة", price: Math.round(fee * 0.6), duration: 15 },
    { name: PROC[spec] || "استشارة متخصصة", price: Math.round(fee * 1.8), duration: 45 },
  ];
}
const DOCTORS = BASE.map((d, i) => {
  const info = SPEC_INFO[d.spec] || SPEC_INFO["أمراض باطنية"];
  const phone = "77" + String(100001 + i * 137).padStart(7, "0"); // 9-digit fictional demo numbers
  return {
    ...d,
    phone,
    whatsapp: phone,
    address: `${d.area} — الشارع الرئيسي، جوار الصيدلية المركزية`,
    bio: info.bio,
    qualifications: info.qual,
    languages: i % 3 === 0 ? ["العربية", "الإنجليزية"] : ["العربية"],
    featured: !!d.featured,
    services: defaultServices(d.spec, d.fee),
    insurance: i % 3 === 0 ? ["خاص", "حكومي"] : (i % 3 === 1 ? ["خاص"] : []),
    teleconsult: i % 4 === 0 ? ["video", "phone"] : (i % 4 === 1 ? ["phone"] : (i % 4 === 2 ? ["video"] : [])),
    active: 1,
    workdays: info.days,
    slots: info.slots,
    holidays: [],
  };
});

const SEED_REVIEWS = [
  { doctorId: 3, patientName: "أم ياسر", rating: 5, comment: "متابعة حمل ممتازة واهتمام كبير بالتفاصيل، أنصح بها." },
  { doctorId: 3, patientName: "م. كريتر", rating: 5, comment: "مواعيد دقيقة وشرح واضح لكل خطوة." },
  { doctorId: 6, patientName: "أبو فهد", rating: 5, comment: "كشف شامل وتخطيط في نفس الزيارة، جزاه الله خيراً." },
  { doctorId: 2, patientName: "أم ليان", rating: 5, comment: "تعامل راقٍ مع الأطفال، ابنتي لا تخاف من الزيارة بعد اليوم." },
  { doctorId: 14, patientName: "سارة ع.", rating: 4, comment: "تنظيف وتبييض نتيجة رائعة، الانتظار قليل." },
];


// ---- Phase D demo data: medical labs + pharmacies (fictional demo data) ----
const LAB_SLOTS = ["08:00 ص", "09:00 ص", "10:00 ص", "11:00 ص", "04:00 م", "05:00 م"];
const TEST_CATALOG = {
  basic: [
    { name: "صورة دم كاملة CBC", price: 6000, fasting: false },
    { name: "سكر صائم", price: 2500, fasting: true },
    { name: "سكر تراكمي HbA1c", price: 8000, fasting: false },
    { name: "وظائف كلى", price: 7000, fasting: true },
    { name: "وظائف كبد", price: 7000, fasting: true },
    { name: "دهون الدم (كوليستيرول وثلاثي)", price: 6500, fasting: true },
    { name: "تحليل بول كامل", price: 3000, fasting: false },
    { name: "هرمون الغدة الدرقية TSH", price: 8000, fasting: false },
    { name: "فحص حمل هرموني Beta-HCG", price: 9000, fasting: false },
    { name: "فيتامين د", price: 15000, fasting: true },
  ],
};
const LABS = [
  { name: "مختبر عدن الطبي", area: "المنصورة", address: "المنصورة — حي السكني، جوار مستشفى الوحدة", phone: "770200001", hours: "8ص – 8م", homeCollection: true, tests: TEST_CATALOG.basic },
  { name: "مختبر النخبة للتحاليل", area: "خورمكسر", address: "خورمكسر — الشارع الرئيسي، أمام الحديقة", phone: "770200002", hours: "8ص – 9م", homeCollection: true, tests: TEST_CATALOG.basic },
  { name: "مختبر الأمل", area: "المعلا", address: "المعلا — الشارع الرئيسي، فوق صيدلية النور", phone: "770200003", hours: "8ص – 2ظ", homeCollection: false, tests: TEST_CATALOG.basic.slice(0, 7) },
  { name: "مختبر الشفاء المركزي", area: "كريتر", address: "كريتر — حي الشهيد خالد، جوار المركز الصحي", phone: "770200004", hours: "8ص – 8م", homeCollection: true, tests: TEST_CATALOG.basic },
  { name: "مختبر الحياة", area: "الشيخ عثمان", address: "الشيخ عثمان — سوق القات المركزي، الدور الثاني", phone: "770200005", hours: "9ص – 6م", homeCollection: false, tests: TEST_CATALOG.basic.slice(0, 8) },
  { name: "مختبر البريقة الحديث", area: "البريقة", address: "البريقة — الطريق البحري، جوار محطة الوقود", phone: "770200006", hours: "8ص – 8م", homeCollection: true, tests: TEST_CATALOG.basic },
].map((l) => ({ ...l, whatsapp: l.phone, slots: LAB_SLOTS }));

const PHARMACIES = [
  { name: "صيدلية العاصمة", area: "المنصورة", address: "المنصورة — الشارع الرئيسي، جوار مطعم الحمراء", phone: "770300001", hours: "8ص – 12م (منتصف الليل)", delivery: true, deliveryFee: 1500, is24h: false, services: ["توصيل منزلي", "قياس ضغط وسكر", "استشارة صيدلانية"] },
  { name: "صيدلية الشفا", area: "خورمكسر", address: "خورمكسر — حي الجامعة، أمام البوابة الرئيسية", phone: "770300002", hours: "8ص – 11م", delivery: true, deliveryFee: 1000, is24h: false, services: ["توصيل منزلي", "قياس ضغط"] },
  { name: "صيدلية النور", area: "المعلا", address: "المعلا — الشارع الرئيسي، تحت عمارة النور", phone: "770300003", hours: "9ص – 9م", delivery: false, deliveryFee: 0, is24h: false, services: ["استشارة صيدلانية", "أدوية مزمنة شهرية"] },
  { name: "صيدلية الحياة", area: "كريتر", address: "كريتر — السوق المركزي، عمارة الحياة", phone: "770300004", hours: "8ص – 12م (منتصف الليل)", delivery: true, deliveryFee: 1500, is24h: false, services: ["توصيل منزلي", "أجهزة طبية منزلية"] },
  { name: "صيدلية الأمل", area: "الشيخ عثمان", address: "الشيخ عثمان — شارع المدارس، جوار الثانوية", phone: "770300005", hours: "8ص – 10م", delivery: true, deliveryFee: 2000, is24h: false, services: ["توصيل منزلي", "قياس سكر ووزن"] },
  { name: "صيدلية التواهي 24 ساعة", area: "التواهي", address: "التواهي — الشارع الرئيسي، مفتوحة طوال الليل", phone: "770300006", hours: "24 ساعة", delivery: true, deliveryFee: 1500, is24h: true, services: ["توصيل ليلي", "إسعافات أولية", "استشارة صيدلانية"] },
].map((ph) => ({ ...ph, whatsapp: ph.phone }));


// Phase E demo medicine inventory (per pharmacy, prices jittered at seed time).
// Alternatives are resolved at seed time by matching generic_name within the same pharmacy.
const MEDICINE_CATALOG = [
  { name: "بنادول", generic: "باراسيتامول", strength: "500mg", form: "أقراص", price: 1800, stock: 40, requiresPrescription: false },
  { name: "أدول", generic: "باراسيتامول", strength: "500mg", form: "أقراص", price: 1500, stock: 25, requiresPrescription: false },
  { name: "فيفادول", generic: "باراسيتامول", strength: "500mg", form: "أقراص", price: 1600, stock: 0, requiresPrescription: false },
  { name: "باراسيتامول شراب أطفال", generic: "باراسيتامول", strength: "250mg/5ml", form: "شراب", price: 2000, stock: 28, requiresPrescription: false },
  { name: "أوميبرازول", generic: "أوميبرازول", strength: "20mg", form: "كبسولات", price: 3500, stock: 30, requiresPrescription: false },
  { name: "أموكسيسيلين", generic: "أموكسيسيلين", strength: "500mg", form: "كبسولات", price: 4200, stock: 18, requiresPrescription: true },
  { name: "أزيثروميسين", generic: "أزيثروميسين", strength: "250mg", form: "أقراص", price: 6800, stock: 12, requiresPrescription: true },
  { name: "سيتيريزين", generic: "سيتيريزين", strength: "10mg", form: "أقراص", price: 2200, stock: 35, requiresPrescription: false },
  { name: "لوراتادين", generic: "لوراتادين", strength: "10mg", form: "أقراص", price: 2100, stock: 0, requiresPrescription: false },
  { name: "ديكلوفيناك بوتاسيوم", generic: "ديكلوفيناك", strength: "50mg", form: "أقراص", price: 2600, stock: 20, requiresPrescription: false },
  { name: "فيتامين سي فوار", generic: "فيتامين سي", strength: "1000mg", form: "فوار", price: 3000, stock: 50, requiresPrescription: false },
  { name: "شراب جوايفينيسين للكحة", generic: "جوايفينيسين", strength: "100ml", form: "شراب", price: 2800, stock: 15, requiresPrescription: false },
  { name: "كريم هيدروكورتيزون", generic: "هيدروكورتيزون", strength: "1%", form: "كريم", price: 2400, stock: 22, requiresPrescription: false },
  { name: "محلول ملحي للأنف", generic: "كلوريد الصوديوم", strength: "0.9%", form: "بخاخ أنف", price: 1500, stock: 60, requiresPrescription: false },
];

module.exports = { DOCTORS, SEED_REVIEWS, SLOT_FULL, WD_SUN_THU, defaultServices, teleForIndex, LABS, PHARMACIES, MEDICINE_CATALOG };
