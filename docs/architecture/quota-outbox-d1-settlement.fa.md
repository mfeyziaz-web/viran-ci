# قرارداد رویداد تسویه سهمیه و تحویل به D1 در VIRAN

**وضعیت:** تصمیم نگاشت شناسه تأیید شده؛ قرارداد اجرایی و Dispatcher هنوز پیاده‌سازی یا فعال نشده‌اند.

## 1. هدف و مرز اعتماد

SQLite-backed Durable Object (DO) مرجع اتمیک رزرو، صدور Grant و قطعی‌کردن مصرف واقعی است. D1 مرجع ثبت تجاری/حسابداری، گزارش‌گیری و تطبیق است.

رویداد DO یک گزارش خام از Worker نیست. DO پس از اعتبارسنجی Grant و تسویه آن، نتیجه قطعی را به‌صورت رویداد پایدار منتشر می‌کند. بنابراین رویداد DO نباید از endpoint عمومی/فعلی `POST /internal/data-plane/usage` عبور داده شود؛ آن endpoint برای گزارش امضاشده Data Plane و مرز HMAC طراحی شده است. مسیر DO→D1 باید مصرف‌کننده داخلی مستقل با قرارداد و idempotency مخصوص خودش داشته باشد.

## 2. هویت و نگاشت

برای جلوگیری از ابهام در FKهای D1، قرارداد پیشنهادی این نگاشت را تثبیت می‌کند:

- هر Ledger متعلق به دقیقاً یک `subscriptionId` است.
- هر Session هنگام بازشدن، هویت ثابت منشأ خود را ثبت می‌کند: `assignmentId`، `workerId`، `sourceInstanceId` و `measurementEpoch`.
- **تصمیم تأییدشده:** هر Byte Grant دقیقاً یک Lease حسابداری در D1 دارد و `leaseId` دقیقاً برابر `grantId` است. این نگاشت یک‌به‌یک و تغییرناپذیر است؛ هر Grant جدید شناسه یکتای خودش را دارد و retry همان Grant شناسه تازه تولید نمی‌کند.
- این تصمیم با D1 فعلی سازگار است: `quota_leases.id` کلید اصلی Lease است و `usage_batches.lease_id` به همان شناسه ارجاع می‌دهد. `quota_leases.idempotency_key` و `usage_batches.idempotency_key` نیز باید در دو فضای نام مستقل و با کلیدهای پایدار پر شوند.
- هر Grant فقط یک گزارش تسویه نهایی دارد؛ بنابراین برای هر Lease یک Batch نهایی ثبت می‌شود. `sequence_number` در Batch باید sequence همان Grant در Session باشد و `batch_id` باید از `reportId` پایدار مشتق/برابر شود؛ این نگاشت هنگام طراحی payload اجرایی تثبیت می‌شود.
- هر Grant حداکثر یک گزارش تسویه نهایی دارد. بنابراین برای همان Lease فقط یک Batch نهایی ثبت می‌شود؛ retry همان رویداد با همان شناسه و همان محتوا duplicate است، نه مصرف جدید.
- failover، Session/Grant جدیدی با هویت Assignment و Worker جدید ایجاد می‌کند. رویدادهای دیررس Session قبلی هویت تاریخی خود را حفظ می‌کنند و به Assignment جدید نسبت داده نمی‌شوند.

## 3. رویدادهای پایدار

Snapshotهای فعلی `ledger.created`، `session.opened` و مانند آن فقط تصویر وضعیت‌اند و برای اعمال حسابداری کافی نیستند. قرارداد نسخه بعد باید رویدادهای دامنه‌ای immutable داشته باشد:

### `quota.grant.issued`

حداقل فیلدها:

- `schemaVersion`
- `eventId` و `eventType`
- `subscriptionId`
- `assignmentId` و `workerId`
- `sessionId`
- `grantId` و `leaseId`
- `sequence`
- `grantedBytes`
- `sourceInstanceId` و `measurementEpoch`
- `issuedAt` و `expiresAt`

این رویداد به D1 اجازه می‌دهد Lease و رزرو متناظر را به‌صورت اتمیک ثبت کند. تا وقتی ثبت این رویداد در D1 تأیید نشده، نباید رویداد تسویه بعدی همان Grant پردازش شود.

### `quota.grant.settled`

حداقل فیلدها:

- تمام شناسه‌های مرجع لازم برای تطبیق با رویداد صدور
- `reportId`
- `bytesUp` و `bytesDown`
- `reportedBytes` که باید دقیقاً برابر مجموع امن این دو باشد
- `observedAt` و `settledAt`

DO باید پیش از ثبت رویداد بررسی کند که هر دو شمارنده عدد صحیح امن و نامنفی باشند، مجموع overflow نکند و مجموع از `grantedBytes` بیشتر نباشد. مقدار رزرو آزادشده برابر Grant منهای مصرف واقعی است؛ D1 نباید مصرف را از روی snapshot یا اختلاف revision حدس بزند.

### رویدادهای وضعیت

رویدادهای `quota.grant.uncertain` و `quota.ledger.revoked` برای audit و هماهنگی وضعیت لازم‌اند. نامعلوم‌بودن گزارش به معنی مصرف صفر نیست؛ رزرو نامعلوم تا reconciliation حفظ می‌شود و نباید در D1 به‌طور خودکار آزاد شود.

## 4. قرارداد Inbox در D1

مصرف‌کننده داخلی باید یک Inbox پایدار داشته باشد که ثبت Inbox و اثر حسابداری را در یک `DB.batch([...])` اتمیک انجام دهد.

الزامات:

1. کلید idempotency پایدار و namespaced باشد؛ برای نمونه `quota:<subscriptionId>:<eventId>`. چون `eventId` عددی در محدوده یک DO است، به‌تنهایی کلید سراسری نیست.
2. Hash محتوای canonical هر رویداد ذخیره شود.
3. همان کلید و همان Hash: پاسخ duplicate بدون اثر دوم.
4. همان کلید با Hash متفاوت، یا Grant/Lease ناسازگار: conflict و قرنطینه؛ نه overwrite.
5. برای `grant.issued`، Lease و افزایش رزرو Subscription در یک batch ثبت شوند.
6. برای `grant.settled`، Inbox و Batch مصرف و تغییرات Triggerهای مربوط به Subscription/Lease در یک batch ثبت شوند.
7. مصرف فقط یک بار به `used_bytes` افزوده شود؛ کاهش رزرو و آزادسازی بخش استفاده‌نشده نیز دقیقاً یک بار انجام شود.
8. ترتیب رویدادهای یک DO حفظ شود. شکست یک رویداد نباید باعث عبور از آن و تأیید رویداد بعدی شود.
9. رویداد ناسازگار به‌صورت پایدار قابل مشاهده و گزارش به Admin باشد؛ حذف یا ACK خاموش مجاز نیست.

این مصرف‌کننده نباید از endpoint گزارش خام Worker استفاده کند یا اعتبار HMAC آن را دور بزند. مرز اعتماد DO باید با binding/namespace اختصاصی و دسترسی داخلی محدود شود؛ جزئیات احراز ارتباط هنگام طراحی Runtime نهایی می‌شود.

## 5. تحویل و ACK

الگوی تحویل حداقل یک‌بار (at-least-once) است:

1. Dispatcher رویدادهای pending را به ترتیب `eventId` از DO می‌خواند.
2. رویداد را در D1 Inbox اعمال می‌کند.
3. فقط در صورت پاسخ قطعی `accepted` یا `duplicate` از D1، همان `eventId` را در DO تحویل‌شده علامت می‌زند.
4. اگر پاسخ D1 مبهم، timeout یا خطا باشد، ACK انجام نمی‌شود؛ retry بعدی با همان idempotency key بی‌خطر است.
5. اگر D1 موفق شود اما ACK در DO شکست بخورد، retry بعدی باید duplicate تشخیص داده شود و سپس ACK شود.
6. هر خطای conflict/validation به صف رسیدگی و هشدار Admin می‌رود؛ رویداد حذف یا به‌عنوان تحویل موفق علامت نمی‌خورد.

D1 و DO تراکنش توزیع‌شده مشترک ندارند؛ بنابراین exactly-once در سطح شبکه ادعا نمی‌شود. اثر حسابداری با Inbox و idempotency به exactly-once effect نزدیک می‌شود.

## 6. سازگاری نسخه‌ها و رویدادهای قدیمی

- payloadهای فعلی Outbox نسخه 0 و 1، snapshot وضعیت‌اند و فاقد هویت کامل Grant/Lease و تفکیک جهت مصرف هستند.
- این payloadها نباید به‌زور به رویداد تسویه تبدیل شوند.
- نسخه جدید باید discriminated و event-specific باشد؛ parser نسخه‌های قدیمی را برای خواندن حفظ می‌کند.
- پیش از فعال‌سازی Dispatcher باید سیاست صریح backlog قدیمی تعیین شود: نگهداری برای audit و بررسی، یا آرشیو کنترل‌شده با ثبت تصمیم. ACK یا حذف خودکار مجاز نیست.
- تغییر مدل DO و SQLite schema باید با migration سازگار و تست restart/upgrade انجام شود.

## 7. تست‌های پذیرش پیش از فعال‌سازی

1. ثبت اتمیک `grant.issued` و رزرو D1؛ retry یکسان بدون رزرو دوم.
2. ثبت `grant.settled`؛ افزایش مصرف واقعی و آزادسازی مانده رزرو دقیقاً یک بار.
3. Upload/Download جداگانه و کنترل `reportedBytes = bytesUp + bytesDown`.
4. شکست D1 پیش از commit؛ رویداد DO pending بماند.
5. commit موفق D1 و شکست ACK DO؛ retry به duplicate برسد و سپس ACK شود.
6. دو Dispatcher هم‌زمان؛ یک اثر حسابداری.
7. رویداد با Hash متناقض یا هویت Assignment/Worker/Lease ناسازگار؛ بدون اثر حسابداری و با قرنطینه.
8. رویداد دیررس Assignment قدیمی پس از failover؛ ثبت روی هویت تاریخی صحیح.
9. Grant نامعلوم؛ رزرو آزاد نشود.
10. restart DO/Worker و replay کل backlog بدون گم‌شدن یا دوباره‌شماری.

## 8. محدودیت اجرا

- تصمیم `leaseId = grantId` تأیید شده، اما هنوز کد، migration یا binding جدیدی ایجاد نشده است.
- هیچ Worker، D1، Durable Object، KV، R2، secret، route یا منبع Cloudflare ساخته یا تغییر داده نشده است.
- هیچ remote Wrangler command یا deploy مجاز نیست.
- پیاده‌سازی فقط پس از تثبیت هویت Session/Grant، قرارداد event payload، Inbox schema و تست‌های محلی انجام می‌شود.
- WireGuard خارج از این مرحله باقی می‌ماند.
