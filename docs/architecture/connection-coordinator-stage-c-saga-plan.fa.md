# طرح Stage C: هماهنگی Saga بین Connection Coordinator و Quota Ledger

## وضعیت

این سند یک طرح اجرایی است؛ هنوز هیچ Saga، مسیر Relay، binding عملیاتی، migration یا اتصال تولیدی اضافه نمی‌کند.

Stage B اکنون یک Connection Coordinator پایدار و Worker-scoped دارد. Quota Ledger نیز عملیات `admitSession` را به‌صورت اتمیک انجام می‌دهد: ساخت Session و رزرو اولین Byte Grant در یک تراکنش داخلی همان Durable Object.

## هدف و مرز Stage C

هدف، ساخت هماهنگ‌کننده‌ای مستقل برای Admission بین دو Durable Object است؛ بدون ادعای تراکنش اتمیک بین آن‌ها.

Stage C فقط این دو دامنه را هماهنگ می‌کند:
- Connection Coordinator: رزرو و فعال‌سازی رکورد اتصال.
- Quota Ledger: ایجاد Quota Session و رزرو اولین Byte Grant.

این مرحله نباید Relay را اجرا کند یا payload را عبور دهد. اتصال واقعی احراز هویت، WebSocket/TCP Relay و جلوگیری قطعی از عبور payload تا پایان Admission متعلق به Stage D است.

## قرارداد پیشنهادی Admission

1. ورودی کامل و canonical اعتبارسنجی شود: Worker، Assignment، Subscription، Connection، Quota Session، Source Instance و Measurement Epoch.
2. شناسه‌های پایدار و deterministic برای command، session و grant از یک درخواست منطقی ساخته شوند؛ retry نباید شناسه تازه تولید کند.
3. ابتدا Connection Coordinator با وضعیت `pending` رزرو کند.
4. سپس Quota Ledger با `admitSession`، Session و اولین Grant را اتمیک ایجاد کند.
5. پس از موفقیت Quota Ledger، Coordinator با همان fencing token به `active` منتقل شود.
6. فقط نتیجه Admission موفق به caller برگردد. Stage C هیچ Relay یا payload forwarding ندارد.

## رفتار در خطا و بازیابی

| نقطه شکست | رفتار ایمن |
|---|---|
| رزرو Coordinator رد شود | عملیات متوقف شود؛ Quota Ledger فراخوانی نشود. |
| پاسخ رزرو نامعلوم/قطع ارتباط | همان command و payload تکرار شود؛ از شناسه جدید استفاده نشود. |
| Quota Ledger درخواست را رد کند | هیچ Relay وجود ندارد؛ رزرو pending باید فقط با مسیر لغو امن و قابل اثبات آزاد شود. |
| Quota Ledger موفق شود ولی پاسخ گم شود | همان session/grant identity تکرار شود؛ Ledger باید نتیجه قبلی را بازگرداند. |
| فعال‌سازی Coordinator نامعلوم/قطع ارتباط | همان activation command تکرار شود؛ تا تعیین تکلیف، هیچ Relay شروع نشود. |
| فعال‌سازی به‌طور قطعی ناممکن شود | ابتدا Quota Session بسته/نامطمئن شود؛ Byte Grant تسویه‌نشده آزاد فرض نشود؛ سپس فقط رزرو pending با مدرک عدم شروع Relay لغو شود. |
| شکست جبران یا ابهام در وضعیت | وضعیت محافظه‌کارانه حفظ و برای reconciliation باقی بماند؛ slot یا quota به‌صورت حدسی آزاد نشود. |

## نکته طراحی باز: لغو رزرو pending

مدل فعلی Coordinator، `pending` را با `confirmClose` نمی‌بندد و `revoke` نیز برای pending مجاز نیست. این رفتار فعلی درست است، چون close باید مدرک Relay داشته باشد.

اما Saga پیش از شروع Relay به مسیر جداگانه‌ای برای جبران رزرو pending نیاز دارد. پیشنهاد:
- افزودن حالت terminal مستقل `aborted` (یا نام معادل)؛ این حالت فقط برای اتصال pending و پیش از هرگونه handoff به Relay مجاز باشد.
- `aborted` فقط با شناسه مدرک جبران معتبر، همان identity و fencing token قابل ثبت باشد.
- این حالت slot اشغال نکند، اما هرگز به‌عنوان Relay-close یا ظرفیت آزادشده از یک اتصال فعال تفسیر نشود.
- مسیر abort باید در Coordinator اتمیک و idempotent باشد.
- اگر احتمال شروع Relay یا ابهام درباره handoff وجود دارد، abort ممنوع است و اتصال باید pending/uncertain و اشغال‌شده باقی بماند.

این تغییر باید پیش از پیاده‌سازی Saga در یک PR مستقل از نظر مدل و تست تثبیت شود؛ استفاده از `closed` برای این منظور توصیه نمی‌شود، چون معنای close تأییدشده Relay را مخدوش می‌کند.

## جبران Quota Ledger

- `admitSession` در Ledger اتمیک است و retry با همان Session/Grant identity نتیجه قبلی را بازیابی می‌کند.
- در صورت نیاز به جبران پس از Admission موفق، `closeSession` Grant تسویه‌نشده را `uncertain` می‌کند؛ این Grant نباید به‌عنوان مصرف صفر یا رزرو آزادشده فرض شود.
- تسویه دیرهنگام گزارش مصرف با همان شناسه‌های یکتا باید همچنان ممکن بماند.
- هیچ جبرانی نباید مصرف واقعی را حذف یا quota رزروشده را زودتر از شواهد معتبر آزاد کند.

## الزامات تست Stage C

- retry و اجرای هم‌زمان Admission با شناسه‌های یکسان.
- قطع پاسخ بعد از هر یک از عملیات Coordinator و Quota Ledger.
- شکست قطعی Quota پس از رزرو pending و جبران امن.
- موفقیت Quota و شکست/انقضای فعال‌سازی Coordinator.
- تکرار عملیات جبران و conflict شناسه با payload متفاوت.
- restart/eviction هر Durable Object بین مراحل Saga.
- عدم شروع Relay و عدم عبور payload در همه سناریوها (تا زمان Stage D، با assertion در مرز orchestrator).
- حفظ slot و quota در هر وضعیت مبهم؛ عدم آزادسازی حدسی.
- عدم تغییر قرارداد ظرفیت: `concurrent_session_slots` همچنان telemetry-only است و `assignment_commitment_slots` منبع جداگانه باقی می‌ماند.

## محدودیت‌های صریح

- هیچ route یا Relay واقعی متصل نمی‌شود.
- هیچ binding تولیدی، namespace، secret، migration، Worker، webhook، cron یا deployment اضافه/فعال نمی‌شود.
- هیچ ادعایی درباره ظرفیت واقعی Cloudflare یا سقف عددی اتصال مطرح نمی‌شود.
- تمام مراحل بعدی همچنان PRهای جداگانه، Draft و ادغام‌نشده خواهند بود تا تأیید صریح کاربر.
