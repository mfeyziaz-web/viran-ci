# گیت امنیتی پیش از TCP Relay در VIRAN

تاریخ: 2026-12-09  
شاخه هدف: `develop`  
وضعیت: طراحی و ممیزی؛ بدون پیاده‌سازی Relay

## 1. تصمیم اجرایی

**هیچ TCP socket، DNS lookup یا Relay نباید در این مرحله ساخته یا فعال شود.**

Handshake آزمایشی فقط WebSocket lifecycle را ثابت کرده است. Parser فعلی VLESS نیز صرفاً header را می‌خواند؛ نه مقصد را ایمن می‌کند و نه مجوز اتصال صادر می‌کند.

گیت امنیتی این سند باید پیش از هر کد اتصال خروجی، در review مستقل تأیید و با تست‌های منفی اجرا شود. تا آن زمان:
- Handler handshake از Worker entry جدا و مسیر prototype باید 404 بماند.
- هیچ outbound TCP، DNS، VLESS authentication یا usage producer فعال نمی‌شود.
- هیچ route، binding، secret، Wrangler config یا Cloudflare resource تغییر نمی‌کند.
- Deploy Guard و اصل هزینه صفر پابرجا هستند.

## 2. مرز اعتماد و تهدیدها

ورودی VLESS و WebSocket کاملاً غیرقابل اعتماد است؛ حتی اگر اتصال TLS باشد. موارد زیر باید به‌عنوان حمله محتمل در نظر گرفته شوند:

1. SSRF به loopback، شبکه خصوصی، link-local، metadata و سرویس‌های مدیریتی.
2. DNS rebinding، تغییر پاسخ DNS بین validation و connect، CNAME chain و پاسخ چندگانه A/AAAA.
3. دور زدن parser با IPv4/IPv6 مبهم، IPv4-mapped IPv6، آدرس‌های transition، نمایش عددی غیرمعمول یا portهای مرزی.
4. جعل UUID یا استفاده از credential متعلق به subscription دیگر.
5. اتصال بدون assignment/lease فعال، اتصال پس از revoke یا انقضای حجم/زمان.
6. مصرف منابع با اتصال‌های هم‌زمان، پیام‌های بزرگ، fragmentهای زیاد، اتصال idle، reconnect storm یا مقصدهای کند.
7. دور زدن شمارنده با payload اولیه، half-close، قطع ناگهانی، retry و ارسال گزارش تکراری یا خارج از ترتیب.
8. نشت credential، UUID، مقصدهای خصوصی یا اطلاعات مشتری در log و error response.

TLS به‌تنهایی هیچ‌یک از مجوزهای مقصد، مالکیت subscription یا سهمیه را اثبات نمی‌کند.

## 3. سیاست مقصد و SSRF

### 3.1 سیاست اولیه کم‌ریسک

برای نخستین نمونه TCP، دامنه‌ها باید تا زمان اثبات resolver امن رد شوند. فقط IP literal با parser استاندارد و canonical قابل بررسی است؛ هیچ تبدیل مبهم یا resolver جانبی نباید در این مسیر پنهان باشد.

پس از پیاده‌سازی و ممیزی resolver امن، پشتیبانی از hostname می‌تواند جداگانه بررسی شود. اتصال به hostname خام با `connect(hostname)` پیش از بررسی همه نتایج DNS قابل قبول نیست؛ در غیر این صورت validation و اتصال ممکن است به دو IP متفاوت برسند.

### 3.2 محدوده آدرس‌های ممنوع

تمام مقصدهای زیر باید رد شوند؛ بررسی باید بر مبنای آدرس canonical و binary انجام شود، نه فقط regex رشته‌ای:

- IPv4: unspecified، current network، private، loopback، link-local، shared address/CGNAT، protocol-assignment، documentation، benchmark، multicast، reserved و limited broadcast.
- IPv6: unspecified، loopback، link-local، unique-local، multicast، documentation، discard-only و سایر special-purpose/reserved ranges.
- IPv4-mapped IPv6 و آدرس‌های transition/tunneling که بتوانند فیلتر IPv4 را دور بزنند.
- هر آدرس داخلی/خصوصی که از CNAME، A یا AAAA به دست آید.
- آدرس‌های metadata و endpointهای مدیریتی، حتی اگر در یک محیط خاص public-looking باشند.

فهرست دقیق prefixها باید از registry معتبر IANA استخراج و به‌صورت تست‌پذیر نسخه‌بندی شود؛ این سند عمداً یک فهرست ناقص و شکننده از CIDRها را جایگزین registry نمی‌کند.

### 3.3 DNS امن در فاز hostname

**یافته ممیزی API در 2026-12-09:** مستندات رسمی `cloudflare:sockets`، `connect()` را با `SocketAddress` شامل `hostname` و `port` توصیف می‌کنند. در قرارداد مستندشده، پارامتر مستقلی برای IP pinning یا تزریق نتیجه DNS ارائه نشده است؛ `SocketInfo.remoteAddress` نیز ممکن است `undefined` باشد. بنابراین از روی API عمومی مستندشده نمی‌توان تضمین کرد که Worker ابتدا یک IP را validate و سپس دقیقاً به همان IP متصل می‌شود. تا زمانی که این قابلیت در runtime واقعی و با تست قابل اثبات نباشد، hostname mode باید بسته بماند.

Cloudflare در troubleshooting رسمی، `localhost`، IPهای private و IPهای خود Cloudflare را نمونه مقصدهای مسدودشده برای TCP socket ذکر می‌کند و اتصال خروجی به port 25 نیز ممنوع است. این محافظت runtime مفید است، اما جایگزین allow/deny policy مستقل VIRAN نیست؛ policy باید پیش از فراخوانی dial اعمال شود و عدم فراخوانی dial در تست اثبات شود.

قبل از اجازه hostname، همه شروط زیر لازم است:

1. resolver مشخص و قابل اتکا با قرارداد timeout و سقف پاسخ؛ هیچ fallback پنهان به resolver دلخواه وجود نداشته باشد.
2. دنبال‌کردن CNAME با سقف عمق و تشخیص loop.
3. بررسی تمام A و AAAAها؛ وجود حتی یک IP ممنوع باید باعث رد کل مقصد شود، نه انتخاب تصادفی یک IP عمومی.
4. اتصال باید به همان IP canonical بررسی‌شده pin شود؛ resolve مجدد در مرحله dial ممنوع.
5. اگر API شبکه امکان pin کردن IP و حفظ hostname موردنیاز برای TLS/SNI را ندهد، hostname mode مسدود می‌ماند.
6. TTL، تغییر رکورد، خطای resolver و پاسخ ناقص نباید باعث fallback به اتصال تأییدنشده شوند.

اگر اجرای این شروط با APIهای Workers Free قابل اثبات نباشد، نباید با DoH تصادفی یا lookup غیرقابل‌اعتماد آن را دور زد؛ hostname mode از MVP حذف می‌شود.

### 3.4 پورت و پروتکل

- در نمونه اولیه، فقط TCP و پورت‌های 80 و 443 مجاز باشند.
- پورت صفر، خارج از محدوده و هر پورت دیگر رد شود.
- UDP، CONNECT-UDP، VLESS UDP و هر فرمان غیر TCP رد شود.
- توسعه allowlist پورت نیازمند تصمیم جداگانه، threat review و تست abuse است.

این محدودیت، دامنه حمله به سرویس‌های مدیریتی و پروتکل‌های غیرمنتظره را کاهش می‌دهد؛ تضمین امنیت کامل نیست.

### 3.5 ممیزی پیاده‌سازی اولیه Destination Policy

ماژول `src/providers/worker-native/destination-policy.ts` در Commit `2681666c1f146c6406d0eb41f2bcd340e86ade85` اضافه شده و تست‌های آن در `test/worker-native-destination-policy.test.ts` قرار دارند. اصلاح انتظار تست IPv6 در Commit `e1720f698ed786fd595eabdfe26d3239435bf374` ثبت شده است.

رفتار واقعی نسخه فعلی:
- فقط IPv4 و IPv6 literal را بررسی می‌کند؛ hostnameها رد می‌شوند.
- فقط پورت 80 و 443 پذیرفته می‌شود.
- IPv4 با parser سخت‌گیرانه dotted-decimal و رد نمایش‌های مبهم بررسی می‌شود.
- IPv4 از یک مجموعه دستی و محافظه‌کارانه CIDRهای deny استفاده می‌کند؛ این مجموعه هنوز استخراج و تطبیق کامل و خودکار با IANA نیست.
- IPv6 فقط محدوده کلی `2000::/3` را می‌پذیرد و چند محدوده بزرگ/ویژه را محافظه‌کارانه رد می‌کند؛ این نیز جایگزین ارزیابی کامل registry نیست.
- تابع pure است و DNS یا socket را فراخوانی نمی‌کند؛ هیچ dial adapter به آن متصل نشده است.

**محدودیت پذیرش:** تست‌های فعلی صحت parser و چند نمونه مثبت/منفی را پوشش می‌دهند، اما اثبات جامع پوشش تمام prefixهای IANA یا امنیت مسیر dial محسوب نمی‌شوند. این ماژول فعلاً prototype filter است و Gate A را عبور نداده است. پیش از هر استفاده در مسیر TCP باید فهرست نسخه‌بندی‌شده IANA، تست‌های مرزی و تست اثبات عدم dial برای تمام موارد ردشده تکمیل شوند.

## 4. احراز هویت و مجوز اتصال

قبل از هر dial باید همه شروط زیر به‌صورت server-side برقرار باشند:

1. UUID از credential فعال و معتبر استخراج و با مقایسه constant-time تطبیق داده شود.
2. UUID به subscription مشخص در دیتابیس/Control Plane نگاشت شود؛ اطلاعات client منبع حقیقت نیست.
3. subscription فعال، زمان انقضا معتبر و حجم باقی‌مانده مثبت داشته باشد.
4. assignment و lease متعلق به همان subscription و Worker/source جاری باشند.
5. lease لغو، منقضی، settled یا در وضعیت uncertain نباشد.
6. سقف تعداد اتصال‌های هم‌زمان و سهمیه منابع رعایت شود.
7. credential مشتری نباید شامل شناسه/ایمیل حساب Cloudflare باشد و نباید در log ثبت شود.

شناسه‌های subscription، assignment، worker، lease، source instance و measurement epoch باید از داده معتبر سمت سرور بیایند؛ هیچ‌کدام از payload مشتری پذیرفته نشوند.

## 5. مرز parser و اتصال

Parser فعلی VLESS باید همچنان pure و بدون side effect بماند. خروجی parser به‌تنهایی مجوز dial نیست.

قرارداد آینده باید مراحل مجزا داشته باشد:

1. محدودسازی اندازه و تعداد پیام‌ها.
2. parse کامل header و رد هر فیلد/command پشتیبانی‌نشده.
3. authenticate credential.
4. resolve و validate مقصد طبق policy.
5. authorize subscription/assignment/lease و ظرفیت.
6. ثبت session/stream identity.
7. فقط سپس ایجاد TCP socket.
8. relay و شمارش bytes در نقطه عبور واقعی.

هیچ کدی نباید از مرحله parse مستقیماً به `connect()` بپرد.

## 6. محدودیت منابع و پایداری

پیش از اجرای Relay باید مقادیر قابل تنظیم و تست‌شده برای موارد زیر تعریف شود:

- حداکثر اندازه header و payload اولیه؛
- حداکثر تعداد اتصال هم‌زمان برای هر subscription، Worker و source؛
- حداکثر اندازه chunk و صف بافر هر جهت؛
- backpressure واقعی؛ هیچ buffer نامحدودی مجاز نیست؛
- connect timeout، idle timeout و حداکثر عمر session؛
- رفتار client/server half-close و خطاهای socket؛
- حداکثر نرخ reconnect و handshake؛
- سیاست close هنگام revoke، expiry یا اتمام quota؛
- محدودیت‌های واقعی CPU و درخواست Workers Free.

مقادیر نهایی نباید حدس زده شوند؛ باید با تست runtime محلی و benchmark محدود تعیین شوند. Workers Free با سقف CPU هر invocation و سقف روزانه درخواست، تضمین ظرفیت یا اتصال دائمی نمی‌دهد.

## 7. شمارش ترافیک و ایمنی سهمیه

- Upload/Download فقط از بایت‌هایی محاسبه شود که واقعاً از دو سمت relay عبور کرده‌اند.
- headerهای VLESS، handshake، پیام‌های کنترلی و داده‌های ردشده نباید به‌اشتباه مصرف مشتری شمرده شوند.
- payload اولیه‌ای که همراه header آمده باید دقیقاً یک‌بار در شمارنده جهت درست لحاظ شود.
- quota باید در حین اتصال enforce شود؛ صرفاً کنترل هنگام شروع کافی نیست.
- پس از اتمام حجم یا زمان، انتقال جدید متوقف و اتصال بسته شود.
- batchها sequence، idempotency و هویت stream/epoch مستقل داشته باشند.
- قطع اتصال یا timeout به معنی Final Watermark نیست.
- در وضعیت uncertain، رزرو نگه داشته شود؛ نبود گزارش، close event یا crash مجوز آزادسازی نیست.
- Final Watermark تا زمان اثبات flush پایدار همه شمارنده‌ها و منع batch بعدی غیرفعال می‌ماند.

## 8. لاگ، خطا و حریم خصوصی

- UUID، bot token، webhook secret، HMAC secret و payload کامل مشتری log نشوند.
- مقصد خام مشتری در log عمومی ثبت نشود؛ در صورت نیاز عملیاتی از شناسه داخلی یا داده حداقلی و کنترل‌شده استفاده شود.
- پاسخ‌های بیرونی خطای عمومی و بدون جزئیات شبکه داخلی باشند.
- خطاهای DNS/socket نباید IP داخلی یا ساختار شبکه را افشا کنند.
- هر رویداد امنیتی باید شناسه correlation غیرحساس داشته باشد؛ دسترسی و مدت نگهداری log باید محدود شود.

## 9. ماتریس تست اجباری پیش از TCP

| شناسه | سناریو | انتظار |
|---|---|---|
| SEC-01 | IPv4 loopback/private/link-local | رد پیش از dial |
| SEC-02 | IPv6 loopback/link-local/ULA/multicast | رد پیش از dial |
| SEC-03 | IPv4-mapped IPv6 و فرم‌های مبهم | رد |
| SEC-04 | دامنه با A/AAAA عمومی و خصوصی مخلوط | رد کل مقصد |
| SEC-05 | CNAME loop یا زنجیره بیش از حد | رد |
| SEC-06 | DNS rebinding بین validate و dial | dial فقط به IP pinشده؛ در غیر این صورت رد |
| SEC-07 | پاسخ DNS خالی، ناقص یا timeout | fail closed |
| SEC-08 | پورت صفر و پورت خارج از allowlist | رد |
| SEC-09 | UUID اشتباه، غیرفعال یا متعلق به کاربر دیگر | رد و بدون dial |
| SEC-10 | subscription/lease منقضی یا revoked | رد و بستن session |
| SEC-11 | سهمیه صفر یا اتمام در حین relay | توقف انتقال و close |
| SEC-12 | buffer/backpressure و مقصد کند | حافظه محدود و بدون رشد نامحدود |
| SEC-13 | قطع ناگهانی هر سمت و half-close | شمارنده پایدار؛ بدون finalization زودهنگام |
| SEC-14 | duplicate/out-of-order/late usage batch | idempotent و reconciliation ایمن |
| SEC-15 | crash قبل/بعد از checkpoint | وضعیت uncertain؛ بدون آزادسازی ناایمن |
| SEC-16 | log و پاسخ خطا | عدم افشای secret، UUID و مقصد داخلی |

هر تست امنیتی باید علاوه بر status، اثبات کند در سناریوی ردشده هیچ socket/dial فراخوانی نشده است. mock کردن صرف پاسخ خطا کافی نیست.

## 10. گیت‌های پذیرش و ترتیب کار

### Gate A — قبل از هر کد TCP
- تعیین IP parser/canonicalization و منبع به‌روز IANA special-purpose ranges.
- تصمیم قطعی درباره MVP فقط-IP و رد hostname تا آماده‌شدن resolver pinning.
- قرارداد server-side auth و lease authorization.
- تعیین پورت‌های مجاز و resource limits.
- threat review مستقل و تست‌های SEC-01 تا SEC-10.

### Gate B — نمونه TCP محلی و محدود
فقط پس از عبور Gate A:
- پیاده‌سازی adapter قابل تزریق برای dial؛
- تست‌های mock که اثبات کنند هیچ مقصد ممنوعی dial نمی‌شود؛
- بدون route عمومی، secret یا Cloudflare resource؛
- benchmark و تست backpressure/close با سقف‌های مشخص.

### Gate C — usage producer
فقط پس از اثبات relay:
- شمارنده دوطرفه؛
- checkpoint پایدار؛
- batch sequence و idempotency؛
- crash/recovery؛
- Final Watermark contract و reconciliation کامل.

عبور از هر Gate نیازمند CI موفق و بازبینی diff است. تست شکست‌خورده یا ناتمام به معنی توقف است؛ مرحله بعد شروع نمی‌شود.

## 11. هزینه و محدودیت اجرایی

این طراحی نباید به Workers Paid، Spectrum، Containers پولی، VPS یا سرویس DNS پولی وابسته شود. هر resolver یا dependency جدید باید از نظر رایگان‌بودن واقعی، محدودیت مصرف، پایداری و وابستگی خارجی ممیزی شود.

اگر اجرای DNS pinning، اتصال امن یا ظرفیت لازم روی Workers Free قابل اثبات نباشد، باید قابلیت محدود یا حذف شود؛ اصل هزینه صفر با وعده عملکرد غیرواقعی نقض نمی‌شود.

## منابع فنی مرجع بررسی‌شده

- Cloudflare Workers TCP sockets: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/ — قرارداد `connect()`, `SocketAddress`, `SocketInfo`، محدودیت مقصدهای مسدود و port 25.
- Cloudflare Workers Connect handler: https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/ — رفتار streamها، half-close و محدودیت‌های ورودی TCP.
- IANA IPv4 Special-Purpose Address Registry: https://www.iana.org/assignments/iana-ipv4-special-registry
- IANA IPv6 Special-Purpose Address Registry: https://www.iana.org/assignments/iana-ipv6-special-registry

Registryهای IANA مرجع تهیه فهرست prefixهای ویژه هستند؛ نباید یک لیست CIDR دستی و قدیمی را معیار نهایی دانست.

## 12. وضعیت فعلی

- ماژول Destination Policy به‌صورت prototype pure اضافه شده، اما هنوز فهرست کامل IANA یا مسیر dial را پیاده‌سازی نمی‌کند.
- تست‌های فعلی آن موفق‌اند؛ این موفقیت فقط پوشش سناریوهای موجود را ثابت می‌کند، نه عبور Gate A.
- هیچ TCP socket، DNS resolver، VLESS authentication، relay، usage producer یا Final Watermark پیاده‌سازی نشده است.
- هیچ Worker route، Wrangler config، binding، secret، migration یا Cloudflare resource تغییر نکرده است.
- Deploy انجام نشده است.
- WireGuard و UDP خارج از محدوده‌اند.
- **وضعیت: prototype filter ثبت شده؛ Gate A هنوز عبور نکرده است.**
