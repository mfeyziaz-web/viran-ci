# ممیزی سازگاری قرارداد Provider RPC با رمزنگاری و Replay موجود VIRAN

**وضعیت:** ممیزی مستندات و Source در شاخه قرارداد Provider RPC؛ فقط‌خواندنی.  
**مبنای بررسی:** commit مبنای PR110 و فایل‌های موجود در همان شاخه در تاریخ 2026-12-26.  
**هدف:** جلوگیری از ساخت رمزنگاری، Replay Store یا تست تکراری و مشخص‌کردن فاصله بین primitive موجود و قرارداد چندحسابی Provider RPC.  
**محدودیت:** این سند هیچ کد Runtime، تست، DDL، Migration، Binding، Secret، Route، Workflow یا منبع Cloudflare را تغییر نمی‌دهد.

## ۱. نتیجه ممیزی

مخزن از قبل یک مجموعه نسبتاً کامل از primitiveهای Ed25519 و replay protection برای مسیر Provisioner challenge دارد. بنابراین تصمیم درست این نیست که برای Provider RPC یک crypto stack جداگانه از صفر ساخته شود.

اما primitive موجود، به‌تنهایی قرارداد کامل چندحسابی Provider RPC نیست. در وضعیت فعلی:
- احراز هویت درخواست Provisioner به یک Worker audience مشخص پیاده‌سازی شده است.
- مسیر challenge برای اثبات possession کلید Worker وجود دارد و در entrypoint پشت feature flag خاموش قرار دارد.
- Durable Object replay store برای nonce وجود دارد و تست integration رقابت/تکرار دارد.
- هیچ command journal عمومی برای Provision/Revoke/Drain، وضعیت‌های uncertain، readback و reconciliation چندمرحله‌ای در این primitive اثبات نشده است.
- Registry کامل هویت و کلید مستقل برای چند Provider و چند Worker، ماتریس authorization عملیات و fencing generation فرمان‌های تغییردهنده، در این مسیر به‌صورت کامل پیاده‌سازی نشده است.

پس PR110 باید به‌عنوان لایه قرارداد عملیات Provider باقی بماند و primitive رمزنگاری موجود را به‌عنوان پایه قابل استفاده مجدد معرفی کند؛ نه اینکه یک سیستم امضای موازی و ناسازگار بسازد.

## ۲. شواهد موجود در Source

### ۲.۱ Ed25519 در Worker Runtime

فایل `test/data-plane-ed25519-worker-crypto.test.ts` در محیط تست Cloudflare Worker این موارد را آزمایش می‌کند:
- تولید کلید Ed25519؛
- export/import کلید Raw و PKCS#8؛
- امضا و Verify؛
- رد بدنه دستکاری‌شده؛
- رد signature دستکاری‌شده.

این تست، سازگاری Web Crypto Ed25519 در محیط Vitest/Cloudflare Worker پیکربندی‌شده را نشان می‌دهد. این به‌تنهایی اثبات استقرار در Production، سازگاری همه نسخه‌های Runtime آینده، امنیت تولید/انتقال Secret یا صحت provisioning کلید نیست.

همچنین ماژول‌های موجود `data-plane-provisioner-request-auth.ts` و `data-plane-worker-challenge-signer.ts` از `crypto.subtle.sign/verify` با الگوریتم Ed25519 استفاده می‌کنند و CryptoKeyهای non-extractable با usage محدود را الزام می‌کنند.

### ۲.۲ قرارداد امضای درخواست Provisioner

primitive موجود در `data-plane-provisioner-request-auth.ts` یک پیام domain-separated می‌سازد:

- domain: `VIRAN-DP-PROVISIONER-REQUEST-V1\0`
- contract integer version؛
- provisionerId؛
- audienceWorkerId؛
- keyId؛
- HTTP method؛
- pathAndQuery؛
- timestampMs؛
- nonce؛
- SHA-256 بدنه خام.

بدنه پیش از JSON parse/hash می‌شود؛ بنابراین تغییر بایت‌های payload امضا را نامعتبر می‌کند. audience و route نیز به امضا متصل‌اند.

### ۲.۳ Replay Store

- `ProvisionerReplayDO` nonce را با کلید مرکب Provisioner + audience Worker + key ID + nonce ثبت می‌کند.
- درج claim با transactionSync و کلید یکتا انجام می‌شود.
- retention حداکثر 240,000 ms در کد محدود شده است.
- تست integration دو adapter مستقل و 20 درخواست هم‌زمان را بررسی می‌کند و انتظار دارد دقیقاً یک درخواست برنده شود.
- در نبود Replay Store، verifier fail-closed است.

این قابلیت را می‌توان برای nonce سطح درخواست Provider RPC reuse کرد؛ اما command idempotency و command journal را جایگزین نمی‌کند. Nonce replay و command dedup دو مسئله متفاوت‌اند.

### ۲.۴ Challenge route

- `POST /internal/data-plane/key-challenge` در Router وجود دارد.
- feature flag آن باید دقیقاً `true` باشد؛ در غیر این صورت route با 404 پنهان می‌ماند.
- نبود تنظیمات اعتماد، کلید یا replay namespace به 503 fail-closed می‌انجامد.
- تست entrypoint replay، امضای نامعتبر و نبود secret binding را پوشش می‌دهد.
- این مسیر challenge است؛ عملیات Provision، Revoke، Health یا Capacity را اجرا نمی‌کند.

## ۳. یافته‌های مهم و اصلاح لازم در قرارداد PR110

### ۳.۱ از canonicalization موازی جلوگیری شود

قرارداد PR110 در نسخه اولیه، فهرست فیلدهای پیام را امضاشده توصیف می‌کند. primitive موجود راه ساده‌تر و کم‌خطر‌تری دارد: امضای tuple ثابت برای transport metadata و hash بایت‌های خام body.

برای نسخه Provider RPC، پیشنهاد اصلاحی:
- transport authentication از primitive موجود استفاده کند؛
- کل payload شامل contractVersion، messageType، operation، providerId، workerId، commandId، correlationId، expiresAt، fencingGeneration و داده operation در body خام قرار گیرد؛
- body hash خام، تمام فیلدهای payload را به امضا متصل کند؛
- HTTP method، path، audience، keyId، timestamp و nonce توسط tuple فعلی امضا شوند؛
- content-type دقیقاً به application/json محدود شود و هرگونه content-type دیگر پیش از parse رد شود؛
- از ساخت canonical JSON دوم، serializer متفاوت یا امضای مبهم بخشی از body اجتناب شود.

این اصلاح نیازمند تطبیق دقیق مسیر نهایی Provider RPC با تابع فعلی است؛ اگر Provider RPC به audience account/Provider و چند Worker نیاز دارد، باید قرارداد audience را با هویت target دقیق توسعه داد، نه اینکه یک Worker ID عمومی یا قابل جعل جایگزین شود.

### ۳.۲ expiresAt و freshness

در primitive موجود، timestampMs و پنجره clock skew در هدرهای احراز هویت بررسی می‌شوند. expiresAt فرمان Provider RPC هنوز در payload عملیاتی جداگانه لازم است تا عمر intent از عمر درخواست HTTP تفکیک شود.

قواعد:
- timestamp/nonce فقط تازگی و یکتایی درخواست حمل‌شده را کنترل می‌کنند.
- expiresAt داخل body امضاشده، اعتبار خود فرمان را کنترل می‌کند.
- retry همان intent باید همان commandId و payload hash را نگه دارد؛ در صورت پایان اعتبار فرمان، نباید با timestamp جدید همان فرمان قدیمی را به‌طور نامحدود احیا کرد.
- برای reconciliation پس از expiry، readback مجاز با درخواست جدید و nonce جدید انجام می‌شود؛ این کار command intent را دوباره اجرا نمی‌کند.

### ۳.۳ Nonce Replay با Command Idempotency یکی نیست

باید دو دفتر منطقی جدا باقی بمانند:
1. **Request replay store:** هر nonce فقط یک بار در scope هویت/مقصد/کلید پذیرفته شود.
2. **Command journal:** همان commandId + همان payloadHash نتیجه قبلی را بازگرداند؛ همان commandId با payloadHash متفاوت رد شود.

تکرار HTTP retry می‌تواند nonce جدید داشته باشد اما همان commandId را در body نگه دارد. در این حالت request از نظر replay تازه است، ولی command از نظر idempotency تکراری است و نباید effect دوم بسازد.

### ۳.۴ Replay retention documentation drift

در مستند `data-plane-provisioner-request-auth.fa.md` توضیح شده که expiresAt nonce برابر timestampMs + maxClockSkewMs است؛ اما Source فعلی هنگام verify مقدار `nowMs + 2 * skew` را به replay store می‌دهد و تست نیز همین رفتار را assert می‌کند.

Source و test فعلی با یکدیگر هم‌خوان‌اند؛ توضیح مستند قدیمی است. این اختلاف باید در اصلاح مستندات مستقل رفع شود. این PR فقط آن را ثبت می‌کند و Source یا سند قبلی را تغییر نمی‌دهد.

### ۳.۵ Durable Replay Store هنوز Command Journal نیست

Replay DO فعلی فقط nonce claims را نگه می‌دارد. جدول command journal باید lifecycle و نتیجه عملیات را با شناسه پایدار نگه دارد؛ از جمله:
- commandId و payloadHash؛
- caller/provider/worker scope؛
- operation و fencing generation؛
- state و transition history؛
- result reference و readback evidence؛
- created/updated/expiry timestamps؛
- وضعیت reconciliation و آخرین خطای عمومی.

طراحی DDL و پیاده‌سازی آن خارج از این ممیزی است و نیازمند گیت اجرایی مستقل خواهد بود.

## ۴. ماتریس قابلیت موجود در برابر نیاز Provider RPC

| قابلیت | شواهد فعلی | وضعیت نسبت به RPC |
|---|---|---|
| Ed25519 sign/verify در Worker test runtime | crypto test و signer/verifier موجود | primitive موجود؛ نیازمند تکرار آزمون در ماتریس Runtime هدف |
| امضای method/path/body hash | Provisioner request auth | قابل استفاده مجدد با تطبیق audience و route |
| nonce تصادفی ۳۲ بایتی | verifier موجود | primitive موجود |
| replay durable و atomic | Replay DO + integration test | قابل استفاده مجدد برای nonce |
| audience pinning | یک audience Worker ID | برای چند Worker/Provider باید scope دقیق‌تر شود |
| key identity مستقل | keyId pin‌شده در runtime challenge | Registry و rotation چند Provider کامل اثبات نشده |
| authorization operation/target | challenge route محدود | ماتریس کامل Provider RPC موجود نیست |
| commandId + payloadHash | در verifier فعلی وجود ندارد | نیاز جدید |
| command journal و state machine | در Replay DO فعلی وجود ندارد | نیاز جدید |
| fencing generation برای mutation | در verifier فعلی وجود ندارد | نیاز جدید |
| Provision/Revoke/Drain command handlers | challenge handler فقط challenge را امضا می‌کند | نیاز جدید |
| Health/Capacity signed reports | primitive گزارش Data Plane جداگانه وجود دارد؛ قرارداد Provider RPC باید دقیقاً تطبیق یابد | نیازمند mapping و audit |
| Usage settlement و terminal evidence | جدا از Provisioner auth و تابع قراردادهای Ledger/Relay است | نباید با Provider RPC ادغام شود |

## ۵. معماری پیشنهادی برای reuse

1. **Transport authentication layer:** استفاده مجدد از Ed25519 request signing/verifying با domain/version مشخص و body hash خام.
2. **Provider identity resolver:** resolve کردن caller key به Provider identity، وضعیت کلید و مجوزهای operation/target از Registry معتبر؛ نه از ادعای payload.
3. **Request replay layer:** reuse کردن durable nonce store یا نسخه‌ای با scope و retention متناسب با Provider RPC.
4. **Command journal layer:** جزء جداگانه برای idempotency، state machine، payload hash، نتیجه و recovery.
5. **Authorization/fencing layer:** بررسی operation/target و fencing generation پیش از effect و ثبت durable آخرین generation پذیرفته‌شده.
6. **Operation handlers:** Provision، Revoke، Drain، Health و Capacity هرکدام قرارداد، schema و state transition مستقل داشته باشند.
7. **Reconciliation:** خواندن وضعیت واقعی Provider و مقایسه با command journal؛ timeout هیچ‌گاه terminal failure تلقی نشود.

هیچ‌یک از این مراحل نباید به مسیر public/customer/Telegram وصل شود.

## ۶. مواردی که پیش از JSON Schema نهایی باید حل شوند

- آیا audience یک Worker دقیق است یا یک Provider service identity با target Worker در body؟ انتخاب باید جلوی cross-worker replay را بگیرد و با استقلال چند Worker در هر Provider سازگار باشد.
- Registry چگونه کلیدهای چند Provider، چند Worker، rotation overlap و revocation را resolve می‌کند؟
- آیا کلیدهای Provisioner موجود با هویت Control Plane آینده قابل reuse هستند یا باید هویت مستقل Control Plane صادر شود؟
- آیا nonce store موجود به‌اندازه کافی از نظر scope/retention برای RPC فرمانی مناسب است یا namespace جدا لازم است؟
- فرمان‌های Provision/Revoke در صورت crash چگونه از command journal به اثر Provider و سپس readback متصل می‌شوند؟
- fencing generation در چه scopeی صادر و نگهداری می‌شود: Provider، Worker یا Assignment؟ برای mutation هر assignment باید scope نهایی بدون ambiguity مشخص شود.
- زمان‌بندی clock skew، command expiry، retry و retention باید با تست fault-injection و اندازه‌گیری Runtime تعیین شود؛ مقدار جدید از روی سند حدس زده نشود.

## ۷. گیت‌های پذیرش این ممیزی

- [x] Source موجود Ed25519 و امضای request بررسی شد.
- [x] تست Worker Web Crypto و تست verifier بررسی شد.
- [x] Durable Object replay و integration test بررسی شد.
- [x] Challenge entrypoint و feature gate بررسی شد.
- [x] تفاوت nonce replay و command idempotency ثبت شد.
- [x] اختلاف مستندات replay retention با Source ثبت شد.
- [ ] audience و Provider/Worker identity mapping نهایی شود.
- [ ] Registry/rotation/revocation چند Provider تعریف و با D4 تطبیق داده شود.
- [ ] command journal و fencing state machine طراحی شود.
- [ ] schema و test vectors نهایی پس از حل موارد بالا استخراج شود.
- [ ] CI روی commit مربوط به PR110 اجرا و نتایج واقعی بررسی شود.

## ۸. مرز ایمنی

- فقط فایل‌ها و تست‌های موجود GitHub خوانده شدند.
- هیچ کد، تست، migration، DDL، binding، secret، route، scheduler یا workflow تغییر نکرد.
- هیچ Cloudflare API یا منبعی فراخوانی یا تغییر داده نشد.
- هیچ PR ادغام نشده و Production فعال نشده است.
