# Stage D3 — ممیزی سیاست صدور اولین Byte Grant

## وضعیت و دامنه

این سند ممیزی کد موجود و قراردادهای لازم پیش از تعیین هر مقدار عددی است. این PR فقط مستندات و تست‌های پیشنهادی را پوشش می‌دهد؛ سیاست عددی جدید، Runtime، SQL، Migration، Binding یا مسیر عمومی ایجاد نمی‌کند.

تصمیم محصولی تثبیت‌شده: **مدل A؛ دقیقاً یک Byte Grant برای هر اتصال**. پس از پایان Grant، همان اتصال تمدید نمی‌شود و مشتری برای ادامه باید اتصال تازه‌ای برقرار کند؛ البته اتصال تازه فقط پس از تعیین تکلیف امن Grant قبلی و ظرفیت Coordinator مجاز است.

## یافته‌های مستقیم از کد

### 1. سیاست اندازه و زمان در مسیر درخواست تزریق می‌شود

- `AdmissionSagaRequest` در `src/providers/worker-native/connection-admission-saga.ts` شامل `requestedBytes`، `grantIssuedAtMs`، `grantExpiresAtMs` و `grantReportingCutoffAtMs` است.
- `validRequest` مثبت و safe integer بودن `requestedBytes`، برابر بودن زمان صدور با `nowMs`، انقضای پس از صدور و رابطهٔ cutoff را کنترل می‌کند.
- این اعتبارسنجی‌ها صحت ساختار و سازگاری زمانی را می‌سنجند؛ منبع معتبر، نسخهٔ سیاست، سقف مجاز یا دلیل انتخاب اندازه را تعیین نمی‌کنند.
- `admitAndStartRelay` همان مقادیر را به Admission می‌دهد و پس از readback فقط تطابق آن‌ها با Grant ذخیره‌شده را می‌سنجد.
- `createInternalRelayRuntime` Ledger را provision می‌کند، اما سیاست Grant یا سازندهٔ درخواست Admission را ارائه نمی‌دهد.
- `prepareAndAdmitVlessRelay` نیز `AdmissionSagaRequest` را از caller می‌گیرد و اندازه/عمر Grant را از quota یا مدت اشتراک استنتاج نمی‌کند.

**نتیجه:** مرز اعتبارسنجی وجود دارد، اما مرز policy authority هنوز در این مسیر تعریف نشده است. هر caller مورد اعتماد که بتواند درخواست بسازد، فعلاً می‌تواند مقادیر ساختاری معتبر ولی از نظر سیاست تجاری نامعتبر پیشنهاد کند.

### 2. Ledger اندازه را به ظرفیت سهمیه محدود می‌کند، نه به سیاست محصول

- `issueByteGrant` مقدار `grantedBytes` را برابر حداقل `requestedBytes` و سهمیهٔ باقی‌مانده قرار می‌دهد.
- کنترل می‌شود Grant از سقف سهمیه عبور نکند و Grant حل‌نشدهٔ دیگری برای همان Session وجود نداشته باشد.
- این منطق سقف مالی/تجاری کل اشتراک را رعایت می‌کند، اما به‌تنهایی یک سقف عملیاتی مستقل برای هر اتصال یا اندازهٔ مطلوب Grant تعیین نمی‌کند.
- Grant و Session با هویت Assignment، Worker، source instance و measurement epoch مرتبط می‌شوند؛ retry همان شناسه فقط با ورودی ثابت پذیرفته می‌شود.

### 3. TTL و مهلت گزارش

- زمان صدور باید برابر زمان Admission باشد.
- Grant باید پیش از انقضای Subscription و حداکثر تا پایان Lease اتصال منقضی شود.
- مدل فعلی reporting cutoff را دقیقاً `expiresAtMs + 600_000` اعتبارسنجی می‌کند.
- این ۶۰۰٬۰۰۰ میلی‌ثانیه صرفاً پنجرهٔ پذیرش گزارش پس از انقضای Grant است؛ نه TTL، نه زمان نگهداری رزرو، نه مجوز آزادسازی و نه سیاست write-off.
- در کد، زمان‌های ورودی از caller می‌آیند؛ یک clock/policy authority واحد که زمان‌ها را محاسبه و نسخه‌بندی کند، در این مرز دیده نشد.

### 4. پایان Grant و رفتار مشتری

- Bridge با همان Grant شروع می‌شود و مجموع upload + download را در برابر سقف همان Grant محدود می‌کند.
- Grant جایگزین یا تمدید درون اتصال وجود ندارد؛ مسیر فعلی نتیجهٔ terminal را برای یک Grant گزارش می‌کند.
- اتمام quota/TTL باعث توقف محلی Bridge می‌شود، اما این رخداد به‌تنهایی مدرک تحویل/عدم تحویل تمام داده‌ها یا مدرک peer-close معتبر نیست.
- بستن محلی WebSocket نمی‌تواند به‌تنهایی شرط settlement عادی یا آزادسازی Coordinator را برآورده کند.
- بنابراین رفتار صحیح محصولی پس از پایان Grant باید قطع اتصال و تلاش مجدد مشتری باشد، اما تلاش مجدد نباید به‌صورت خودکار رزرو نامعلوم قبلی را آزاد یا نادیده بگیرد.

## شکاف‌های سیاستی که هنوز تصمیم عددی ندارند

هیچ‌یک از موارد زیر را نباید از quota بسته، مدت اشتراک، سرعت شبکه یا اندازهٔ chunk حدس زد:

1. اندازهٔ پایهٔ `requestedBytes` برای هر اتصال.
2. حداقل و حداکثر مجاز `requestedBytes` و رفتار وقتی سهمیهٔ باقی‌مانده کمتر از حداقل است.
3. TTL پایه و سقف TTL هر Grant.
4. نسبت TTL Grant به Lease اتصال و حاشیهٔ زمانی لازم برای پایان کنترل‌شده.
5. نسخه‌بندی و انتشار policy؛ retry باید همان snapshot immutable را بازپخش کند.
6. clock authority، تحمل اختلاف ساعت و رفتار زمان نامعتبر/عقب‌رفته.
7. سقف تعداد اتصال مجدد در بازهٔ زمانی و backoff مشتری، بدون ایجاد راهی برای دور زدن رزرو نامعلوم.
8. retention و escalation برای Grant/Session نامعلوم؛ reporting cutoff به‌تنهایی retention یا write-off نیست.

## قرارداد پیشنهادی پیش از پیاده‌سازی

یک سرویس trusted و versioned باید پیش از ساخت `AdmissionSagaRequest`، snapshot سیاست را از منبع پیکربندی معتبر resolve کند و ورودی immutable تولید کند. این snapshot حداقل شامل موارد زیر باشد:

- `policyId` و `policyVersion`
- `requestedBytes`
- `issuedAtMs` و `expiresAtMs`
- `reportingCutoffAtMs`
- شناسه‌های پایدار Subscription، Assignment، Worker و Connection
- مقدار Lease اتصال و رابطهٔ اعتبارسنجی آن با Grant

قواعد لازم:

- مقدارها از caller عمومی یا payload مشتری پذیرفته نشوند.
- تغییر policy فقط روی اتصالات جدید اثر بگذارد؛ retry یک request از همان snapshot قبلی استفاده کند.
- snapshot در payload hash/idempotency boundary لحاظ شود؛ تغییر مقدار با همان request ID باید conflict بدهد.
- هیچ‌گاه از حجم بسته یا مدت اشتراک به‌طور ضمنی مقدار Grant ساخته نشود.
- اگر policy غایب، نامعتبر، ناسازگار یا نسخهٔ آن غیرقابل resolve بود، پیش از Coordinator reservation و پیش از صدور Grant، درخواست رد شود.
- اندازهٔ اعطاشده همچنان توسط Ledger به سهمیهٔ باقی‌مانده محدود شود.
- هیچ مسیر تمدید Grant در همان اتصال اضافه نشود.

این قرارداد هنوز مجوز انتخاب مقادیر عددی یا تغییر API نیست؛ ابتدا باید ورودی‌های محصولی و تست‌های مرزی تأیید شوند.

## تست‌های الزامی پیش از Runtime integration

1. رد `requestedBytes` صفر، منفی، غیر integer، خارج از safe integer و بزرگ‌تر از سقف policy.
2. رد policy ناشناخته، غیرفعال، ناقص یا نسخهٔ ناسازگار؛ بدون Coordinator reservation و بدون Grant.
3. اثبات اینکه مشتری نمی‌تواند اندازه، TTL، issuedAt یا cutoff را override کند.
4. retry با همان request ID و snapshot دقیق، همان Grant را بازمی‌گرداند.
5. retry با همان request ID و policy version/bytes/timestamps متفاوت، conflict می‌دهد.
6. تغییر active policy بین تلاش اول و retry، snapshot قبلی را تغییر نمی‌دهد.
7. Grant expiry هرگز از Subscription expiry یا Coordinator lease فراتر نمی‌رود.
8. boundaryهای زمان: اکنون، لحظهٔ expiry، لحظهٔ cutoff، ساعت عقب‌رفته و timestamp نامعتبر.
9. باقی‌ماندهٔ سهمیه کمتر از requestedBytes؛ Ledger فقط مقدار باقی‌مانده را می‌دهد و اگر صفر باشد Admission رد می‌شود.
10. اتمام Grant باعث توقف همان اتصال می‌شود؛ صدور Grant دوم برای همان Session/Connection ممنوع می‌ماند.
11. اتصال مجدد تا وقتی Grant قبلی unresolved است، رزرو قبلی را آزاد نمی‌کند و رفتار fail-closed قابل مشاهده دارد.
12. گزارش دیررس فقط با مدرک authoritative و در پنجرهٔ مجاز بررسی می‌شود؛ شمارنده‌های reserve-before-forward به‌عنوان بایت تحویل‌شده پذیرفته نمی‌شوند.

## تصمیم‌ها و موارد خارج از دامنه

- Model A (یک Grant برای هر اتصال) تثبیت شده است.
- هیچ مقدار عددی برای bytes، TTL، backoff یا retention در این سند تصویب نشده است.
- ۶۰۰٬۰۰۰ میلی‌ثانیه cutoff موجود حفظ می‌شود و معنای آن گسترش نمی‌یابد.
- هیچ settlement خودکار، آزادسازی خودکار رزرو یا Coordinator slot بر مبنای timeout اضافه نمی‌شود.
- هیچ route عمومی، ترافیک مشتری، deployment، Cloudflare resource، secret، binding، webhook، cron یا migration ایجاد نمی‌شود.
- PR باید Draft و باز بماند و با PR82 به‌صورت زنجیره‌ای بررسی شود؛ ادغام نیازمند تأیید صریح جداگانه است.

## معیار عبور

ابتدا policy authority و snapshot/idempotency contract باید با تست‌های خالص تثبیت شوند. بعد از آن، مقادیر عددی فقط با شواهد ظرفیت/رفتار عملیاتی و تصمیم محصولی جداگانه تعیین می‌شوند. تا آن زمان مسیر فعلی باید بدون policy فرضی و بدون فعال‌سازی عمومی باقی بماند.
