# ماشین حالت انقضای Lease، مهلت گزارش دیررس و آزادسازی رزرو

**وضعیت:** طراحی معماری مورد تأیید برای ادامه بررسی؛ سند طراحی است، نه Migration اجرایی.  
**شاخه:** `develop`  
**مبنای طراحی:** Schema واقعی `0001`، Guardهای Subscription در `0004`، طرح Outbox→D1 و ممیزی انقضای Lease.  
**مرز:** هیچ کد اجرایی، Migration، تست، منبع Cloudflare یا Deploy در این مرحله تغییر نمی‌کند.

## 1. هدف و اصول غیرقابل‌نقض

این طراحی سه اتفاق مستقل را از هم جدا می‌کند:

1. **پایان اعتبار سرویس Lease:** پس از `expires_at` دیگر نباید مصرف جدیدی از آن Lease آغاز شود.
2. **پایان مهلت گزارش‌دهی:** مدتی برای رسیدن گزارش‌هایی که قبل از انقضا مشاهده شده‌اند در نظر گرفته می‌شود.
3. **آزادسازی رزرو:** فقط پس از تعیین تکلیف حسابداری Lease و به‌صورت اتمیک انجام می‌شود.

بنابراین `expires_at` به‌تنهایی مجوز آزادسازی رزرو نیست.

اصول:
- زمان انقضا جلوی استفاده جدید را می‌گیرد؛ grace period فقط برای تحویل گزارش‌های دیررس است، نه تمدید دسترسی.
- هر بایت مصرف‌شده فقط یک بار در `used_bytes` ثبت می‌شود.
- هر مقدار رزرو فقط یک بار آزاد می‌شود.
- گزارش دیررس هرگز به Assignment یا Worker جدید منتقل نمی‌شود.
- گزارش با هویت ناقص، ترتیب نامعتبر، hash متعارض یا مصرف بالاتر از سقف، بی‌صدا حذف نمی‌شود؛ quarantine و ممیزی می‌شود.
- `uncertain` به معنی مصرف صفر نیست و اجازه آزادسازی خودکار رزرو نمی‌دهد.
- زمان و cutoff از ساعت سرور معتبر D1/Worker و timestamp ثبت‌شده در رویداد استفاده می‌کنند؛ timestamp ارسالی مشتری/Worker به‌تنهایی مرجع تصمیم‌گیری نیست.

## 2. دو مسیر گزارش‌دهی، دو روش نگهداری رزرو

طرح Outbox قبلی دو مالکیت گزارش را تعریف کرده است. ماشین حالت باید هر دو را پشتیبانی کند، بدون مخلوط کردن حسابداری آن‌ها.

### 2.1 `data_plane_stream`

- گزارش‌ها افزایشی و دارای `sequence_number` هستند.
- هر گزارش معتبر و پذیرفته‌شده، مصرف واقعی را به `used_bytes` اضافه می‌کند و همان مقدار را از رزرو باقی‌مانده این Lease کم می‌کند.
- در پایان، فقط با دریافت watermark نهایی و تأیید کامل بودن توالی گزارش‌ها می‌توان مانده رزرو را آزاد کرد.
- گزارش دیررس فقط وقتی قابل اعمال است که زمان مشاهده آن حداکثر `expires_at` و زمان دریافت آن حداکثر cutoff مصوب باشد؛ دریافت پس از cutoff به quarantine می‌رود.

### 2.2 `quota_do_final`

- Grant تا دریافت یک settlement نهایی، کل رزرو خود را نگه می‌دارد.
- settlement نهایی یک بار مصرف واقعی Upload و Download را ثبت می‌کند و تمام رزرو باقی‌مانده Grant را آزاد می‌کند.
- settlement نهایی همان رویداد تعیین تکلیف است؛ رویداد جداگانه watermark برای تکمیل توالی گزارش لازم نیست.
- اگر settlement تا cutoff نرسد، Grant به وضعیت uncertain می‌رود و رزرو تا reconciliation قطعی نگه داشته می‌شود.

**قاعده:** هیچ Lease نباید هم‌زمان در هر دو مسیر گزارش شود. `reporting_mode` باید هنگام صدور Lease تعیین و immutable باشد.

## 3. مدل زمانی پیشنهادی

برای Lease جدید این زمان‌ها نگهداری شوند:

- `issued_at`: زمان صدور.
- `expires_at`: پایان مجاز بودن مصرف جدید.
- `reporting_cutoff_at`: آخرین زمان دریافت گزارش عادی/دیررس برای این Lease.
- `closed_at`: زمان ثبت transition عملیاتی.
- `reservation_released_at`: زمان آزادسازی رزرو.

رابطه:
`reporting_cutoff_at = expires_at + late_report_grace_seconds`

مقدار `late_report_grace_seconds` در این مرحله عمداً تعیین نشده است. باید به‌عنوان تنظیم نسخه‌دار و قابل ممیزی تصویب شود و مقدار مؤثر آن هنگام صدور Lease ذخیره شود؛ تغییر تنظیمات نباید مهلت Leaseهای قبلی را به‌صورت retroactive تغییر دهد.

شرط پذیرش گزارش دیررس:
- هویت Lease، Subscription، Assignment، Worker، Session و measurement epoch کاملاً منطبق باشد.
- `observed_at <= expires_at`.
- `received_at <= reporting_cutoff_at`.
- idempotency، payload hash و sequence معتبر باشند.
- Subscription هنوز اجازه ثبت مصرف در سقف مجاز را داشته باشد.

گزارشی که پس از cutoff برسد حتی اگر ادعا کند پیش از انقضا مشاهده شده، در مسیر عادی حسابداری اعمال نمی‌شود؛ در quarantine می‌ماند تا reconciliation یا تصمیم اپراتوری. این cutoff، پذیرش خودکار را محدود می‌کند و به‌تنهایی اثبات نمی‌کند هیچ گزارش دیگری در مسیر انتقال باقی نمانده است.

## 4. ماشین حالت عملیاتی و حسابداری

وضعیت عملیاتی Lease و وضعیت رزرو دو محور جدا هستند.

### 4.1 وضعیت عملیاتی

| وضعیت | معنی |
|---|---|
| `active` | Lease هنوز از نظر زمانی معتبر است. |
| `expired` | زمان مجاز مصرف تمام شده است؛ مصرف جدید ممنوع است. |
| `exhausted` | کل Grant طبق گزارش معتبر مصرف شده است. |
| `revoked` | Lease به دلیل failover، لغو یا توقف قطعی دسترسی بسته شده است. |

### 4.2 وضعیت رزرو

| وضعیت | معنی |
|---|---|
| `held` | هنوز مقداری رزرو متعلق به این Lease در Subscription نگهداری می‌شود. |
| `released` | تمام رزرو متعلق به این Lease آزاد شده است. |
| `not_applicable` | داده legacy که مقدار رزرو مستقل آن قابل اثبات نیست؛ dispatch خودکار ممنوع. |

### 4.3 انتقال‌های مجاز

| رخداد | وضعیت عملیاتی | رزرو | رفتار حسابداری |
|---|---|---|---|
| صدور Grant | active | held | افزایش رزرو به اندازه Grant |
| رسیدن expires_at | expired | held | جلوگیری از مصرف جدید؛ هنوز رزرو آزاد نمی‌شود |
| گزارش Stream معتبر در grace | expired | held | ثبت مصرف و کاهش رزرو به همان میزان، یک‌بار |
| watermark نهایی کامل | expired | released | آزادسازی مانده رزرو |
| settlement نهایی DO | expired/exhausted | released | ثبت مصرف واقعی و آزادسازی کل مانده رزرو |
| cutoff با گزارش ناقص/نامعلوم | expired | held | uncertain؛ هشدار و reconciliation؛ بدون آزادسازی |
| revoke قطعی با پایان مصرف | revoked | released | آزادسازی مانده رزرو فقط یک‌بار |
| گزارش پس از cutoff | بدون تغییر | بدون تغییر | quarantine؛ هیچ اثر حسابداری خودکار |
| legacy نامشخص | حفظ وضعیت | not_applicable | عدم dispatch و عدم تغییر رزرو |

وضعیت `expired + held` عمدی است: دسترسی پایان یافته اما حسابداری هنوز نهایی نشده است.

## 5. رزرو: منبع حقیقت و قواعد اتمیک

### 5.1 ستون رزرو مختص Lease

در Migration آینده، علاوه بر `reservation_state`، یک ستون عددی مانند `reservation_held_bytes` برای هر Lease لازم است. صرفاً اتکا به `remaining_bytes` کافی نیست، چون معنی و زمان کاهش آن در Stream و DO-final متفاوت است.

قواعد:
- صدور Lease جدید: `reservation_held_bytes = granted_bytes` و state برابر `held`.
- Stream: هر batch معتبر، به میزان `billable_bytes` از `reservation_held_bytes` و `subscriptions.reserved_bytes` کم می‌کند.
- DO-final: تا settlement نهایی، مقدار held کاهش نمی‌یابد؛ settlement تمام مانده held را آزاد می‌کند.
- expiry: فقط وضعیت عملیاتی را می‌بندد؛ مقدار held را دست نمی‌زند.
- final release: `released_bytes = reservation_held_bytes`؛ سپس held صفر و state برابر released می‌شود.
- legacy: مقدار قابل اثبات ندارد؛ `not_applicable` و بدون آزادسازی خودکار.

قیدهای داده‌ای پیشنهادی:
- held: مقدار `reservation_held_bytes` معلوم و بزرگ‌تر از صفر است.
- released: مقدار `reservation_held_bytes = 0` است.
- not_applicable: مقدار رزرو Lease برای حسابداری خودکار قابل استفاده نیست.
- `subscriptions.reserved_bytes` هرگز منفی نمی‌شود و با مجموع رزروهای قابل اثبات سازگار می‌ماند.

### 5.2 عملیات آزادسازی

هر مسیر آزادسازی باید در یک D1 batch اتمیک:
1. Lease را با شرط `reservation_state = 'held'` و هویت مورد انتظار بخواند/به‌روزرسانی کند.
2. دقیقاً مقدار `reservation_held_bytes` را از `subscriptions.reserved_bytes` کم کند.
3. رکورد release با event key یکتا درج کند.
4. Lease را به `reservation_state = 'released'` و مقدار held صفر تغییر دهد.
5. رویداد Inbox را applied کند.

اگر transition شرطی هیچ ردیفی را تغییر نداد، عملیات نباید کاهش رزرو انجام دهد. اگر یک رویداد قبلاً با همان idempotency و hash اعمال شده، پاسخ duplicate است؛ همان کلید با hash متفاوت conflict/quarantine است.

D1 batch و قیدهای یکتا مرز اتمیک اثر حسابداری‌اند؛ نباید ادعای تراکنش توزیع‌شده DO و D1 یا exactly-once شبکه‌ای مطرح شود.

## 6. تکمیل گزارش Stream و watermark

Grace period زمانی به‌تنهایی کامل بودن Stream را اثبات نمی‌کند. برای آزادسازی امن Stream باید Data Plane یک پیام نهایی معتبر ارائه کند که حداقل شامل این موارد باشد:

- هویت کامل Lease و Stream.
- `final_sequence_number` یا watermark معادل.
- مجموع نهایی Upload و Download.
- timestamp نهایی و شناسه یکتای close event.
- امضای معتبر همان مرجع مورد اعتماد گزارش‌ها.

D1 باید:
1. تمام sequenceها تا watermark را داشته باشد یا شکاف‌ها را به‌طور قطعی توضیح داده باشد.
2. مجموع batchهای پذیرفته‌شده را با مجموع نهایی تطبیق دهد.
3. هر اختلاف یا batch مفقود را quarantine کند.
4. فقط پس از تطبیق، مانده رزرو را آزاد کند.

اگر watermark نهایی نرسد، یا sequence gap/اختلاف وجود داشته باشد، Lease در `expired + held` باقی می‌ماند و به صف uncertain/reconciliation می‌رود. آزادسازی زمان‌محور در این وضعیت مجاز نیست مگر سیاست کسب‌وکار صریحاً پذیرش ریسک گزارش مفقود را تصویب کند.

## 7. رفتار Subscription

انقضای Lease با انقضای خود Subscription یکی نیست.

- Lease منقضی: همان Grant دیگر قابل استفاده نیست؛ ممکن است Subscription هنوز فعال باشد و پس از بررسی ظرفیت/کیفیت Grant جدید بگیرد.
- Subscription منقضی یا exhausted: Grant جدید ممنوع است و Assignment/credential باید طبق چرخه پایان Subscription متوقف شود.
- انقضای Subscription به‌تنهایی رزرو Leaseهای نامعلوم را بدون reconciliation آزاد نمی‌کند.
- وقتی Subscription exhausted می‌شود، Trigger فعلی `0001` رزرو را صفر و Leaseهای فعال دیگر را revoke می‌کند. طراحی Migration باید این رفتار را بازبینی کند تا با `reservation_held_bytes` و release ledger دو بار حساب نشود.
- مسیر Suspend اپراتوری موجود در `subscription-operator-transitions.ts` مسیر دستی جداگانه است و نباید با Worker انقضای زمان‌بندی‌شده یکی فرض شود.

## 8. Overage و گزارش خارج از cutoff

تا وقتی تصمیم محصولی برای بدهی/overage تصویب نشده:
- اگر مصرف معتبرِ گزارش‌شده از سقف Subscription عبور کند، کل اثر متعارض در quarantine بماند.
- `used_bytes` از `quota_bytes` عبور نکند.
- قید فعلی سقف `used_bytes` حذف یا تضعیف نشود.
- گزارش خام، هویت، hash، زمان‌ها و علت quarantine حفظ شوند.
- گزارش پس از cutoff به‌صورت خودکار مصرف قابل پرداخت یا بدهی ایجاد نکند.
- Finance/اپراتور بعداً می‌تواند با سیاست مصوب، adjustment جداگانه ثبت کند؛ این مرحله مدل بدهی را طراحی یا اجرا نمی‌کند.

## 9. Scheduler و بازیابی

Worker زمان‌بندی‌شده آینده باید فقط candidateها را پیدا کند؛ منطق حسابداری در سرویس دامنه و D1 batch باقی بماند.

چرخه پیشنهادی:
1. candidateهای `active AND expires_at <= now` را پیدا کند و transition عملیاتی را به expired انجام دهد.
2. candidateهای `expired AND reporting_cutoff_at <= now AND reservation_state = held` را برای reconciliation انتخاب کند.
3. برای DO-final، settlement نهایی یا وضعیت uncertain را بررسی کند.
4. برای Stream، watermark نهایی، کامل بودن sequence و تطبیق counters را بررسی کند.
5. فقط مورد قطعی را release کند؛ موارد مبهم را quarantine/uncertain کرده و برای مدیر گزارش بسازد.
6. اجرای مجدد scheduler باید idempotent باشد؛ batch شکست‌خورده نباید اثر جزئی باقی بگذارد.

Scheduler نباید با تکیه بر `remaining_bytes = 0`، `closed_at` یا گذشت زمان به‌تنهایی نتیجه بگیرد که رزرو آزاد شده است.

## 10. تست‌های پذیرش اجباری

### زمان و دسترسی
1. Lease پیش از expires_at فعال و قابل استفاده بماند.
2. در expires_at مصرف جدید رد شود؛ هیچ تمدید ضمنی رخ ندهد.
3. Subscription فعال بتواند پس از بررسی مستقل Grant تازه بگیرد، بدون استفاده مجدد از Lease قبلی.
4. تغییر تنظیم grace روی Lease صادرشده قبلی اثر نگذارد.

### گزارش دیررس و cutoff
5. گزارش با observed_at پیش از انقضا و received_at در grace، با هویت و sequence معتبر پذیرفته شود.
6. گزارش با observed_at پس از انقضا رد/quarantine شود.
7. گزارش دریافت‌شده پس از cutoff به‌طور خودکار حسابداری نشود.
8. watermark با sequence gap یا counter mismatch رزرو را آزاد نکند.
9. نبود watermark تا cutoff باعث uncertain و نگهداری رزرو شود.
10. watermark تکراری همان نتیجه idempotent را بدهد؛ hash متفاوت conflict شود.

### رزرو و race
11. expiry به‌تنهایی reserved_bytes را تغییر ندهد.
12. Stream batch پذیرفته‌شده پس از expiry ولی در grace، رزرو held را فقط یک بار کاهش دهد.
13. settlement نهایی DO تمام مانده held را فقط یک بار آزاد کند.
14. race بین expiry، batch، watermark، settlement و revoke فقط یک اثر release بسازد.
15. دو Scheduler هم‌زمان نتوانند رزرو را دوبار کم کنند.
16. batch شکست‌خورده هیچ تغییر جزئی در Lease، Inbox، release ledger یا Subscription باقی نگذارد.
17. retry بعد از commit و timeout، duplicate را تشخیص دهد.
18. reserved_bytes هیچ‌گاه منفی نشود و از سقف عدد صحیح امن عبور نکند.

### هویت و سقف
19. گزارش با Assignment/Worker/Session/epoch نامنطبق quarantine شود.
20. Lease با reporting_mode مخالف از endpoint مربوطه گزارش نپذیرد.
21. overage بدون سیاست بدهی quarantine شود و CHECK سقف حفظ بماند.
22. Lease legacy با هویت ناقص یا reservation state نامعلوم خودکار release نشود.
23. exhausted Subscription و Leaseهای متعدد با release ledger دچار double-release نشوند.

## 11. تصمیمات محصولی باز و پارامترهای لازم پیش از Migration

این موارد در طراحی به‌صورت ورودی لازم‌اند و هنوز مقدار مصوب ندارند:

1. `late_report_grace_seconds`: طول مهلت دریافت گزارش دیررس.
2. سیاست نهایی overage: quarantine-only یا مدل بدهی/adjustment مالی.
3. حداکثر زمان نگهداری حالت uncertain و مسیر escalation اپراتوری.
4. مرجع/قرارداد تولید watermark نهایی برای Data Plane و امکان فنی تضمین ترتیب و completeness.

**پیشنهاد ایمن فعلی:** overage در quarantine بماند؛ Lease در پایان اعتبار، دسترسی را از دست بدهد؛ گزارش دیررس فقط در cutoff مصوب و با هویت معتبر پذیرفته شود؛ در نبود watermark/settlement قطعی، رزرو در حالت held باقی بماند و هشدار برای مدیر ایجاد شود. این پیشنهاد به معنی تعیین مقدار grace نیست.

## 12. مرز اجرا

- این سند فقط طراحی ماشین حالت و reconciliation است.
- هیچ Migration SQL یا Trigger ایجاد/اعمال نشده است.
- هیچ کد اجرایی یا تستی تغییر نکرده است.
- هیچ Worker، D1، DO، KV، R2، Secret، Binding، Route یا دامنه‌ای در Cloudflare ایجاد/تغییر/حذف نشده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- Deploy Guard فعال می‌ماند.
- WireGuard خارج از این مرحله است.
