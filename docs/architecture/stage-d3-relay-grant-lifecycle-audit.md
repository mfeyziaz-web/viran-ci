# ممیزی چرخهٔ عمر Byte Grant برای D3-D

## وضعیت و نتیجهٔ اجرایی

این PR فقط ممیزی کد و ثبت تصمیم‌های لازم است. نتیجهٔ اصلی: **D3-D هنوز نباید چرخهٔ Relay را یکپارچه کند**؛ زیرا مدل فعلی Grant را برای Admission اولیه و خاتمهٔ اتصال پوشش می‌دهد، اما تمدید Grant در یک اتصال زنده و خاتمهٔ عادی ناشی از اتمام/انقضای Grant را کامل نمی‌کند.

این ممیزی بر مبنای زنجیرهٔ PR68 تا PR73 و SHA نهایی PR73 انجام شده است. هیچ policy عددی، سقف بایت یا مدت Grant در این سند تصویب نمی‌شود.

## شواهد مستقیم در کد

### 1. مسیر Admission فقط Grant شمارهٔ ۱ را ایجاد و تأیید می‌کند

- `AdmissionSagaRequest` شامل `requestedBytes`، `grantId`، `grantIssuedAtMs`، `grantExpiresAtMs` و `grantReportingCutoffAtMs` است.
- `admitConnection` در Saga، `quotaLedger.admitSession` را فراخوانی می‌کند و readback را با `grant.sequence === 1` و همان شناسه/مقادیر ورودی تطبیق می‌دهد.
- مدل `admitQuotaSession` ابتدا Session را باز می‌کند و سپس فقط Grant با sequence برابر ۱ را می‌سازد.
- Durable Object متد عمومی `issueGrant` دارد و مدل، sequenceهای بعدی را می‌پذیرد؛ اما وجود این primitive به معنی وجود orchestration امن تمدید در Relay نیست.
- مدل صدور Grant تا زمانی که Grant قبلی همان Session در وضعیت `settled` نباشد، Grant دیگری را رد می‌کند؛ Grant نامطمئن نیز تا reconciliation حل نشود مانع Grant بعدی است.

**نتیجه:** تمدید درون یک اتصال زنده در مسیر فعلی پیاده‌سازی نشده است. فراخوانی مستقیم `issueGrant` از bridge یا caller، بدون پروتکل مستقل هویت، fencing، گزارش و readback، مجاز نیست.

### 2. Relay فقط یک Grant را به بودجهٔ مشترک متصل می‌کند

- `PreparedWebSocketTcpBridge.start(grant)` یک Grant را به اتصال bind می‌کند.
- `SharedRelayByteBudget` سقف همان Grant را برای مجموع upload و download اعمال می‌کند.
- بعد از start، bridge Grant دیگری دریافت یا تعویض نمی‌کند.
- `PreparedRelayTerminalResult` فقط یک `grantId` و شمارنده‌های نهایی همان بودجه را گزارش می‌کند.
- `settleAndCloseRelay` نیز یک Grant را settle می‌کند و سپس Coordinator را می‌بندد؛ قرارداد فعلی برای چند Grant متوالی در یک اتصال تعریف نشده است.

**نتیجه:** معماری فعلی از نظر composition یک اتصال = یک Grant است. هر policy انتخابی باید یا این محدودیت را صریحاً بپذیرد یا پیش از D3-D یک پروتکل چند-Grant طراحی و آزموده شود.

### 3. اتمام quota یا انقضای Grant، close evidence قابل‌قبول تولید نمی‌کند

- هنگام رسیدن به سقف Grant یا عبور از `expiresAtMs`، bridge تابع `terminate` را اجرا می‌کند.
- `terminate` ابتدا state را به `stopped` تغییر می‌دهد و سپس در صورت نیاز close محلی WebSocket را آغاز می‌کند.
- handler رویداد close وقتی state برابر `stopped` است، رویداد را نادیده می‌گیرد؛ بنابراین close محلی بعد از quota exhaustion/expiry به peer-close evidence تبدیل نمی‌شود.
- `settleAndCloseRelay` فقط close تمیز مشاهده‌شده از peer با `wasClean === true` و code برابر 1000 را می‌پذیرد.
- برای نتیجهٔ terminal غیرقابل‌قبول یا مبهم، orchestrator Grant را در صورت امکان uncertain می‌کند و Coordinator را آزاد نمی‌کند.

**نتیجه:** quota exhaustion و grant expiry در پیاده‌سازی فعلی به‌طور پیش‌فرض مسیر settlement و آزادسازی عادی ندارند؛ احتمالاً به وضعیت uncertain و نگه‌داشتن reservation/slot منتهی می‌شوند. این رفتار fail-closed است، اما برای یک پایان تجاری عادی کافی نیست.

### 4. reporting cutoff، مهلت گزارش است نه policy تمدید

- اعتبارسنجی فعلی reporting cutoff را دقیقاً ۶۰۰٬۰۰۰ میلی‌ثانیه بعد از انقضای Grant می‌خواهد.
- این مقدار فقط grace window گزارش را مشخص می‌کند.
- این مقدار، طول عمر Grant، سقف Grant، زمان تمدید یا رفتار اتصال در پایان Grant را تعیین نمی‌کند.

**نتیجه:** از مقدار ۱۰ دقیقه نباید به‌عنوان Grant TTL یا زمان تمدید برداشت شود.

### 5. مرزهای زمانی در حال حاضر یک clock واحد ندارند

- Admission زمان را از درخواست ورودی می‌گیرد.
- bridge در بررسی expiry از `Date.now()` استفاده می‌کند.
- ثبت settlement در Quota Ledger نیز زمان داخلی DO را با `Date.now()` می‌گیرد.
- terminal orchestrator تابع clock تزریق‌پذیر دارد، اما این موضوع به‌تنهایی clock مشترک و monotonic برای تمام مراحل ایجاد نمی‌کند.

**نتیجه:** policy باید مرجع زمان، حداکثر اختلاف قابل‌قبول، deadlineهای ثابت در retry و رفتار عقب‌گرد ساعت را تعیین کند. زمان جدید نباید برای تغییر payload یک عملیات replayشده جایگزین زمان قبلی شود.

## دو مدل معماری که باید پیش از پیاده‌سازی انتخاب شوند

### مدل A — یک Grant برای هر اتصال

- هر اتصال حداکثر یک Grant دریافت می‌کند.
- سقف Grant باید از policy سروری versioned بیاید و مقدار واقعی readback شدهٔ `grantedBytes` بر Relay حاکم باشد.
- اتصال می‌تواند پیش از مصرف کامل Grant با close تمیز peer خاتمه یابد و مصرف واقعی settle شود.
- برای quota exhaustion و grant expiry باید قرارداد terminal مستقل و قابل‌اثبات تعریف شود؛ close محلی به‌تنهایی evidence آزادسازی نیست.
- اتصال بعدی می‌تواند Grant جدیدی با Session جدید یا قرارداد Session موجود دریافت کند؛ این موضوع باید صریح شود.

**مزیت:** کوچک‌ترین دامنهٔ تغییر؛ با مدل فعلی یک Grant و یک terminal settlement هم‌راستاست.

**هزینه/محدودیت:** سقف هر اتصال محدود می‌شود و رفتار عادی هنگام رسیدن به سقف/expiry باید پیش از فعال‌سازی حل شود.

### مدل B — چند Grant در یک اتصال زنده

- بعد از settle شدن هر Grant، صدور Grant بعدی با sequence افزایشی و شناسه‌های پایدار انجام می‌شود.
- قبل از تغییر بودجهٔ bridge باید Grant جدید از Quota Ledger صادر، readback و از نظر Session/Assignment/Worker/Connection/Fencing/expiry تأیید شود.
- در هر لحظه فقط یک Grant باز برای Session مجاز است.
- گزارش هر Grant باید دقیقاً یک‌بار settle شود؛ نتیجهٔ مبهم، تمدید را متوقف و اتصال را uncertain می‌کند.
- bridge به پروتکل تعویض اتمیک بودجه، توقف pumpها در مرز Grant، جلوگیری از race upload/download و حفظ backpressure نیاز دارد.
- terminal orchestrator باید تمام Grantهای همان اتصال را با report IDهای مستقل reconcile کند؛ یک `grantId` در نتیجهٔ نهایی کافی نیست.

**مزیت:** اتصال طولانی می‌تواند با quota باقی‌مانده ادامه یابد.

**هزینه:** تغییر چندجزئی در DO orchestration، bridge، terminal settlement، گزارش مصرف و ماتریس failure-injection لازم است. این مدل با یک تغییر کوچک در `issueGrant` کامل نمی‌شود.

## پیشنهاد فنی

برای MVP، **مدل A (یک Grant برای هر اتصال)** کم‌ریسک‌تر است؛ اما تا زمانی که دو مورد زیر طراحی و تست نشوند، حتی مدل A نیز آمادهٔ اجرا نیست:

1. پایان quota exhaustion / grant expiry چگونه با evidence معتبر settle می‌شود، بدون اینکه close محلی به‌اشتباه peer evidence تلقی شود؟
2. در صورت اتمام Grant پیش از اتمام اشتراک، کاربر باید اتصال را ببندد و اتصال جدید بسازد یا رفتار دیگری لازم است؟

این پیشنهاد، تصویب مقدار `requestedBytes` یا Grant TTL نیست. این مقادیر همچنان باید در policy مستقل و نسخه‌دار از منبع معتبر تعیین شوند.

## تصمیم‌های لازم پیش از کدنویسی D3-D

1. انتخاب مدل A یا B.
2. تعیین منبع سروری و نسخه‌دار برای `requestedBytes`؛ نه مقدار ارسالی مشتری و نه GB بسته به‌تنهایی.
3. تعیین Grant TTL و deadlineهای reporting/lease با clock policy روشن.
4. تعریف terminal settlement برای quota exhaustion و expiry، با evidence مستقل از close محلی.
5. تعیین رفتار مشتری در پایان Grant و امکان/عدم امکان اتصال مجدد.
6. تعیین reconciliation و retention برای Grantهای uncertain و Coordinatorهای occupied.

## معیار پذیرش بعدی

- هیچ Grant جدیدی پیش از settlement قطعی Grant قبلی برای همان Session صادر نشود.
- هیچ اتصال با Grant نامعتبر، منقضی یا متعلق به هویت دیگر start نشود.
- `grantedBytes` readbackشده، نه `requestedBytes`، سقف واقعی Relay باشد.
- upload و download از یک بودجهٔ مشترک استفاده کنند.
- quota exhaustion و expiry به‌صورت صریح و قابل‌تکرار settle یا uncertain شوند؛ هیچ release حدسی وجود نداشته باشد.
- replay از همان شناسه‌ها، sequence، payload و deadlineها استفاده کند.
- تمام Grantها و گزارش‌ها در مسیر چند-Grant، در صورت انتخاب مدل B، جداگانه و قابل‌ردیابی باشند.
- هیچ route عمومی، production binding، secret، migration، Cloudflare resource، webhook، cron یا deployment فعال نشود.

## حفاظ‌ها

این PR فقط مستندات است. هیچ policy عملیاتی یا مقدار عددی تصویب نمی‌کند. هیچ ترافیک زنده یا عملیات Cloudflare اجرا نمی‌شود. PRها Draft/open/unmerged باقی می‌مانند. WireGuard خارج از دامنه است.
