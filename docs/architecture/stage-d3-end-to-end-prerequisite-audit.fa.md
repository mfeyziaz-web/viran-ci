# بررسی پیش‌نیازهای اتصال End-to-End در D3-D

## وضعیت

این PR یک بررسی فنی و ثبت موانع است؛ پیاده‌سازی مسیر نهایی Relay تا زمانی که سیاست Grant و منبع معتبر وضعیت Quota مشخص نشده، عمداً متوقف می‌ماند.

مبنای بررسی: زنجیرهٔ PR68 تا PR71، با آخرین SHA تأییدشدهٔ PR71:
`31382a7e08262d346a3221b652a392d36a20bc91`.

## یافته‌های تأییدشده در کد

### 1. سیاست Grant هنوز ورودی مورداعتماد ندارد

- `AdmissionSagaRequest` در `connection-admission-saga.ts` تمام این مقادیر را از caller می‌گیرد: `requestId`، `connectionId`، `quotaSessionId`، `grantId`، `requestedBytes`، `nowMs`، زمان انقضا، مهلت pending، `fencingToken` و زمان انقضای lease.
- اعتبارسنجی فعلی الزام می‌کند `grantIssuedAtMs === nowMs`، زمان reporting دقیقاً ۶۰۰٬۰۰۰ میلی‌ثانیه پس از انقضای Grant باشد و Grant پیش از lease اتصال منقضی شود.
- مدل Quota مقدار واقعی را به شکل `min(requestedBytes, availableBytes)` محاسبه می‌کند؛ بنابراین `requestedBytes` سقف تخصیص در هر Grant است، نه مقدار مصرف قطعی.
- هیچ‌یک از این قواعد، منبع تصمیم‌گیری برای اندازهٔ Grant، طول عمر آن یا سیاست تمدید Grant را تعیین نمی‌کنند.
- استفاده از GB بسته، مدت اشتراک، حدس ظرفیت Worker یا یک مقدار ثابت آزمایشی به‌عنوان سیاست Grant مجاز نیست.

**نتیجه:** تا تصویب policy versioned و منبع معتبر ورودی آن، ساخت `AdmissionSagaRequest` در runtime باید fail-closed بماند. هیچ مقدار پیش‌فرضی اضافه نشود.

### 2. Quota Ledger provisioning وجود دارد، اما هنوز به مسیر Admission متصل نشده است

- سرویس `src/services/quota-ledger-provisioning.ts` از D1، اشتراک فعال را می‌خواند و `quota_bytes` و `expires_at` را به‌عنوان snapshot تجاری معتبر استفاده می‌کند.
- این سرویس Registry را با کلید قطعی `subscription:<id>` claim می‌کند، همان Durable Object را resolve می‌کند، در صورت نبود Ledger آن را ایجاد می‌کند و سپس وضعیت را دوباره می‌خواند.
- در retry یا crash بین ایجاد DO و فعال‌سازی Registry، سرویس همان DO را دوباره می‌خواند و snapshot را بررسی می‌کند؛ اختلاف identity یا quota/expiry باعث quarantine می‌شود.
- تست‌های `test/quota-ledger-provisioning.test.ts` ایجاد، retry idempotent، بازیابی پس از crash، mismatch هویت و رد اشتراک غیرفعال را پوشش می‌دهند.
- بنابراین ادعای «نبود provisioning/reconciliation» دقیق نبود و اصلاح شد: **منطق provisioning و تست‌های آن موجود است.**
- شکاف فعلی این است که `createInternalRelayRuntime` فقط namespace و stub را resolve می‌کند و `provisionQuotaLedger` هنوز در مسیر Admission/Relay فراخوانی نشده است. در `src/index.ts` نیز route داخلی VLESS و binding مربوط به `CONNECTION_COORDINATOR` ثبت نشده‌اند؛ binding مربوط به `QUOTA_LEDGER` برای scheduler وجود دارد.
- `QuotaLedgerDO.createLedger` به‌تنهایی idempotent نیست؛ ایمنی retry فعلی از orchestration سرویس provisioning و readback آن حاصل می‌شود. فراخوانی مستقیم این متد بدون آن orchestration نباید در مسیر runtime جدید استفاده شود.

**نتیجه:** provisioning تازه‌ای از صفر لازم نیست. گام بعد، اتصال سرویس موجود به orchestrator با D1 snapshot معتبر و بررسی دوبارهٔ Registry/DO در مرز Admission است؛ سپس تست‌های race، قطع پاسخ و اختلاف snapshot باید همان مسیر composition را پوشش دهند.

### 3. هویت و شناسه‌های Admission هنوز تولید و پایدار نشده‌اند

- Saga برای retry دقیق، تمام شناسه‌ها و زمان‌های ورودی را در payload hash و command IDهای deterministic استفاده می‌کند.
- PR71 این ورودی‌ها را تولید نمی‌کند و عمداً آن‌ها را به caller مورداعتماد واگذار کرده است.
- تولید تصادفی مجدد شناسه‌ها در retry می‌تواند به conflict یا ایجاد وضعیت نامعلوم منجر شود.
- Worker و Subscription کلید انتخاب DOهای جداگانه‌اند؛ این انتخاب باید فقط از هویت احراز‌شده و Assignment معتبر حاصل شود.

**نتیجه:** یک لایهٔ server-side admission-intent لازم است که شناسه‌ها و snapshot immutable درخواست را پیش از اولین side effect بسازد و در retry همان مقادیر را بازیابی کند. تولید شناسه از سمت مشتری یا تولید مجدد در هر retry ممنوع است.

### 4. payload اولیهٔ VLESS هنوز وارد مسیر quota-gated نشده است

- `createBoundedVlessRequestPipeline` درخواست کامل را parse و احراز هویت می‌کند و سپس بافر داخلی خود را پاک می‌کند.
- `prepareAndAdmitVlessRelay` درخواست parseشده و WebSocket را می‌گیرد، اما قرارداد فعلی آن مرحلهٔ تحویل صریح payload استخراج‌شده از همان پیام VLESS به Bridge را تعریف نمی‌کند.
- Bridge فعلی پیام‌های WebSocket را صف‌بندی می‌کند؛ این به‌تنهایی تضمین نمی‌کند payloadی که همراه header اولیه دریافت شده، دقیقاً یک‌بار و بدون عبور زودهنگام منتقل شود.

**نتیجه:** قرارداد D3-D باید payload اولیه را به‌عنوان یک ورودی باینری مستقل و immutable حمل کند؛ آن را فقط پس از readback معتبر Admission و شروع Bridge به همان SharedRelayByteBudget upload بدهد. تست باید اثبات کند payload نه گم می‌شود، نه دوباره‌شماری می‌شود و نه پیش از مجوز ارسال می‌شود.

### 5. terminal settlement هنوز به composition D3-C متصل نشده است

- `settleAndCloseRelay` در ماژول جداگانهٔ terminal orchestrator پیاده‌سازی شده است.
- `prepareAndAdmitVlessRelay` پس از start، Bridge را برمی‌گرداند؛ اما انتظار برای `bridge.done` و فراخوانی terminal orchestrator را انجام نمی‌دهد.
- بنابراین هنوز یک owner واحد برای lifecycle کامل از شروع Relay تا settlement و readback نهایی وجود ندارد.

**نتیجه:** D3-D باید یک orchestration واحد بسازد که پس از start، Promise نهایی Bridge را دقیقاً یک‌بار مصرف کند و تمام خروجی‌ها را به terminal orchestrator بسپارد. خطای transport یا نتیجهٔ مبهم نباید مسیر جایگزین برای آزادسازی Coordinator بسازد.

### 6. clock و deadlineها چندمنبعی هستند

- زمان Admission و Grant از ورودی caller می‌آید.
- start barrier زمان فعلی را از تابع `now` می‌خواند.
- Bridge زمان را با `Date.now()` بررسی می‌کند.
- Quota Ledger زمان settlement را داخل DO با `Date.now()` ثبت می‌کند.

**نتیجه:** قرارداد clock باید صریح باشد: زمان مشاهده‌شده، زمان صدور Grant، lease Coordinator، expiry و reporting cutoff باید در محدوده‌های سازگار و با قواعد retry روشن باشند. اختلاف یا عقب‌گرد ساعت باید fail-closed شود؛ نباید timestamp قدیمی با زمان جدید جایگزین شود.

## ترتیب لازم برای ادامهٔ D3-D

1. تعریف و تصویب Grant Policy نسخه‌دار: منبع `requestedBytes`، مدت Grant، reporting cutoff، حداکثر تمدید و قواعد تخصیص مجدد پس از settlement.
2. تعریف Quota Ledger provisioning/reconciliation از snapshot معتبر D1 و تست replay، تعارض و قطع پاسخ.
3. تعریف Admission Intent پایدار برای شناسه‌ها، زمان‌ها، Worker/Assignment و snapshot policy؛ با retry دقیق.
4. تکمیل قرارداد payload اولیه و انتقال آن به Bridge پس از readback معتبر.
5. ساخت lifecycle orchestrator واحد: آماده‌سازی → Admission → Relay → terminal settlement → readback.
6. افزودن تست‌های failure injection برای تمام مرزهای await، از دست رفتن پاسخ، retry، quota، expiry، payload و close.

## معیار پذیرش

- هیچ مقدار Grant، شناسه یا deadline از سمت مشتری یا مقدار حدسی ساخته نشود.
- Ledger فقط از snapshot معتبر Subscription ساخته و با همان snapshot reconcile شود.
- هر retry از همان Admission Intent و همان command IDs استفاده کند.
- صفر بایت پیش از readback موفق Coordinator و Quota Ledger ارسال شود.
- payload اولیه دقیقاً یک‌بار و تحت همان بودجهٔ مشترک upload/download حساب شود.
- terminal settlement فقط با evidence معتبر close اجرا شود.
- در وضعیت نامعلوم، Grant و Coordinator آزاد نشوند.
- هیچ route عمومی، migration، binding تولیدی، secret، Cloudflare resource، webhook، cron یا deployment در این مرحله فعال نشود.

## حفاظ‌ها

این PR فقط مستندات است. هیچ route عمومی یا ترافیک زنده‌ای ایجاد نمی‌کند. هیچ PR ادغام نمی‌شود. WireGuard خارج از دامنه است.
