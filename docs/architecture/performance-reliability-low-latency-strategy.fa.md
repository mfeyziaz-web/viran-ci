# VIRAN — راهبرد عملکرد، پایداری اتصال و کاهش تأخیر

تاریخ: 2026-12-09  
شاخه: `develop`  
وضعیت: اصل معماری و برنامه ارزیابی؛ بدون تغییر مسیر اجرایی یا منابع Cloudflare

## 1. اصل غیرقابل مذاکره

VIRAN نباید صرفاً بر BPB Worker Panel، Zeus یا یک پیاده‌سازی موجود تکیه کند. این پروژه باید به‌طور مستمر از مستندات رسمی Cloudflare، RFCها و استانداردهای شبکه، پروژه‌های متن‌باز معتبر، تجربه‌های عملیاتی و اندازه‌گیری مستقیم در شبکه‌های هدف یاد بگیرد.

هدف‌های عملکردی:
- پایداری اتصال و بازیابی سریع پس از اختلال؛
- کمینه‌کردن latency و jitter؛
- کاهش packet loss و قطع‌شدن‌های ناخواسته؛
- رفتار قابل پیش‌بینی در شبکه‌های موبایل، ثابت و مسیرهای ناپایدار؛
- حفظ امنیت، حریم خصوصی و حسابداری دقیق مصرف؛
- قابل اجرا ماندن معماری اصلی در پلن رایگان Cloudflare و با بودجه صفر.

هیچ محصول، تکنیک یا ادعای عملکردی فقط به دلیل شهرت یا تبلیغ وارد معماری نمی‌شود. هر انتخاب باید با محدودیت‌های واقعی، آزمایش و شواهد پشتیبانی شود.

## 2. روش تحقیق و تصمیم‌گیری

برای هر قابلیت مهم، حداقل این منابع بررسی شوند:
1. مستندات رسمی و محدودیت‌های جاری Cloudflare؛
2. استانداردها و RFCهای مرتبط؛
3. پیاده‌سازی‌های متن‌باز معتبر و مستندات فنی آن‌ها؛
4. تجربه‌های عملیاتی و گزارش‌های فنی، با تفکیک تجربه شخصی از شواهد قابل تکرار؛
5. آزمایش مستقیم روی runtime محلی و در صورت اجازه صریح، محیط آزمایشی واقعی؛
6. آزمون از شبکه‌های هدف و ISPهای مختلف، نه فقط از یک نقطه جغرافیایی.

برای هر گزینه، موارد زیر ثبت شود:
- هدف فنی و فرضیه؛
- مزایا و معایب؛
- اثر بر RTT، jitter، packet loss، throughput و reconnect؛
- هزینه و سهمیه رایگان، شامل سقف روزانه و رفتار هنگام عبور از سقف؛
- محدودیت‌های Cloudflare و وابستگی‌های خارجی؛
- تهدیدهای امنیتی و حریم خصوصی؛
- روش آزمون، نتیجه و تصمیم نهایی: پذیرفته، رد یا نیازمند تحقیق بیشتر.

## 3. یافته‌های اولیه Cloudflare

### 3.1 Worker placement و Smart Placement

Cloudflare به‌صورت پیش‌فرض Worker را نزدیک محل دریافت درخواست اجرا می‌کند. Smart Placement می‌تواند اجرای Worker را برای کاهش round-trip بین Worker و backend جابه‌جا کند؛ برای Workerهایی که به چند backend یا یک دیتابیس دوردست متصل‌اند مفید است.

**محدودیت مهم برای VIRAN:** Smart Placement به معنی انتخاب بهترین مسیر اینترنتی بین دستگاه مشتری و endpoint یا تضمین پینگ پایین VPN نیست. مستندات آن عمدتاً درباره بهینه‌سازی مسیر Worker تا backend و اجرای fetch handler هستند. بنابراین فقط در مسیر Control Plane و ارتباط با backend، پس از benchmark، بررسی شود؛ نه به‌عنوان راه‌حل مستقیم Data Plane.

### 3.2 Durable Objects و WebSocket Hibernation

Cloudflare توصیه می‌کند برای WebSocketهای طولانی‌مدتِ نیازمند state از Durable Objects و Hibernation API استفاده شود. در حالت hibernation اتصال WebSocket مشتری می‌تواند باز بماند، درحالی‌که Object از حافظه خارج می‌شود؛ با دریافت پیام دوباره فعال می‌شود. Ping/pong خودکار و attachmentهای پایدار نیز قابلیت‌های مفیدی‌اند.

این قابلیت برای session coordination، signaling، مدیریت اتصال و پیام‌های کنترلی گزینه مناسبی برای ارزیابی است؛ اما نباید با تضمین relay دائمی و بدون وقفه اشتباه شود.

محدودیت‌های مهم:
- hibernation، اتصال WebSocket ورودی را حفظ می‌کند؛ اما outbound connection باز، از جمله TCP socket، می‌تواند مانع hibernation شود و باعث duration usage شود.
- پیام‌ها و eventها CPU و سهمیه مصرف می‌کنند.
- وضعیت درون حافظه هنگام hibernation از بین می‌رود؛ اطلاعات لازم باید در attachment یا storage ذخیره و بازیابی شوند.
- در Workers Free، Durable Objects فقط با SQLite backend در دسترس‌اند و سقف‌های رایگان دارند؛ عبور از سقف می‌تواند عملیات را با خطا متوقف کند.
- بنابراین DO برای مدیریت session باید جدا از جریان پرترافیک داده ارزیابی شود؛ انتقال هر chunk ترافیک از مسیر DO بدون benchmark و محاسبه هزینه مجاز نیست.

### 3.3 Workers TCP sockets

Cloudflare Workers امکان outbound TCP با `connect()` و streamهای readable/writable را ارائه می‌کند. این قابلیت از نظر فنی برای بررسی TCP relay مهم است، اما وجود API به معنی مناسب‌بودن آن برای VPN پرترافیک یا تضمین کیفیت نیست.

مواردی که باید قبل از استفاده اثبات شوند:
- مسیر واقعی client → Cloudflare edge → outbound destination؛
- latency، jitter و packet loss در هر دو جهت؛
- backpressure، نیمه‌بستن اتصال، قطع ناگهانی و reconnect؛
- محدودیت تعداد socket و CPU؛
- رفتار هنگام runtime update و failover؛
- امکان enforce کردن quota و شمارش دقیق byteها؛
- محدودیت‌های مقصد و DNS/SSRF؛
- مصرف سهمیه رایگان در بار واقعی.

طبق مستندات Cloudflare، outbound TCP به محدوده IPهای خود Cloudflare مسدود است و socket باز در Durable Object می‌تواند مدت اجرای آن را تحت تأثیر قرار دهد. این محدودیت‌ها باید در طراحی و تست لحاظ شوند.

### 3.4 WebSocket و پایداری اتصال

Cloudflare WebSocket را روی پلن‌های مختلف پشتیبانی می‌کند، اما runtime update یا shutdown می‌تواند اتصال‌های باز را قطع کند. بنابراین کلاینت و سرور باید reconnect، backoff، jitter تصادفی، احراز هویت مجدد و بازیابی وضعیت را پشتیبانی کنند.

Heartbeat باید برای تشخیص اتصال مرده و حفظ اتصال در برابر idle timeout طراحی شود؛ اما heartbeat بیش‌ازحد پرتکرار می‌تواند مصرف CPU، پیام و باتری را بالا ببرد. فاصله heartbeat باید با اندازه‌گیری واقعی انتخاب شود.

Cloudflare اعلام می‌کند Argo با WebSockets سازگار نیست؛ پس Argo نباید به‌عنوان راه‌حل WebSocket/VPN در معماری فرض شود.

### 3.5 Argo Smart Routing

Argo مسیرهای شبکه‌ای Cloudflare به origin را برای ترافیک پشتیبانی‌شده بهینه می‌کند، اما add-on پولی است و با WebSockets سازگار اعلام نشده است. در نتیجه با اصل بودجه صفر و مسیر اصلی VIRAN سازگار نیست و از معماری اجرایی حذف می‌شود. صرفاً می‌تواند به‌عنوان مرجع مفهومی در مطالعات شبکه باقی بماند.

## 4. سیاست طراحی عملکرد Data Plane

1. Control Plane از Data Plane جدا بماند؛ عملیات مدیریتی و دیتابیس نباید در مسیر هر chunk داده قرار گیرند.
2. در مسیر داده از serialization، JSON و logging غیرضروری پرهیز شود؛ parsing حداقلی و bufferهای محدود استفاده شود.
3. Backpressure واقعی در هر دو جهت اجباری است؛ هیچ صف یا buffer نامحدودی مجاز نیست.
4. reconnect با exponential backoff و jitter انجام شود؛ retry storm ممنوع است.
5. session identity و وضعیت قابل بازیابی باشند؛ قطع runtime نباید به مصرف دوباره، آزادسازی اشتباه ظرفیت یا گم‌شدن گزارش منجر شود.
6. health check باید کیفیت واقعی را از دسترس‌پذیری ساده تفکیک کند.
7. انتخاب Worker بر اساس کیفیت اندازه‌گیری‌شده، packet loss، jitter، RTT، ظرفیت واقعی و سلامت باشد؛ load balancing صرفاً ثانویه است.
8. failover باید hysteresis و حداقل زمان ماندگاری داشته باشد تا نوسان لحظه‌ای باعث جابه‌جایی پی‌درپی نشود.
9. مسیر fallback باید مستقل و قابل آزمون باشد؛ fallbackی که همان مسیر یا نقطه شکست را دارد، افزونگی واقعی نیست.
10. هیچ ادعای «پینگ پایین»، «بدون قطعی» یا «سرعت تضمینی» بدون داده چندشبکه‌ای منتشر نشود.

## 5. طرح سنجش کیفیت

برای هر endpoint/Worker و از هر نقطه آزمون، این شاخص‌ها ثبت شوند:
- TCP connect time و TLS/handshake time، جداگانه؛
- RTT در بازه‌های زمانی و percentileهای p50، p90 و p95؛
- jitter؛
- packet loss و timeout؛
- throughput آپلود و دانلود در بار کنترل‌شده؛
- زمان reconnect و موفقیت reconnect؛
- نرخ قطع ناخواسته و session duration؛
- مصرف CPU، تعداد درخواست، DO duration و storage operations؛
- نرخ خطا و زمان بازیابی پس از اختلال.

آزمون‌ها باید حداقل شامل شبکه موبایل و ثابت، چند ISP و چند زمان پرترافیک/کم‌ترافیک باشند. یک ping ساده ICMP یا یک تست از دیتاسنتر، نماینده کیفیت تونل واقعی نیست. پروب‌ها باید پروتکل و مسیر نزدیک به استفاده واقعی مشتری را بسنجند.

داده‌های آزمون باید timestamp، منطقه/شبکه، نسخه کلاینت و endpoint را داشته باشند؛ اما اطلاعات هویتی و مقصدهای خصوصی مشتری ذخیره نشوند.

## 6. قواعد تصمیم معماری

- گزینه‌ای که latency را کم می‌کند ولی مصرف رایگان را غیرقابل پیش‌بینی یا هزینه اجباری ایجاد می‌کند، برای معماری اصلی رد می‌شود.
- گزینه‌ای که روی یک ISP بهتر است ولی روی ISP دیگر ناپایدار است، بدون سیاست انتخاب مسیر و آزمون گسترده پذیرفته نمی‌شود.
- Smart Placement برای تأخیر client-to-edge تضمین محسوب نمی‌شود.
- Durable Object Hibernation برای مدیریت اتصال مفید است، اما معادل اجرای دائمی و رایگان relay نیست.
- Argo، Spectrum، Workers Paid، VPS و سرویس‌های پولی در معماری صفرهزینه اصلی مجاز نیستند.
- در صورت ناسازگاری نیاز کیفیت با محدودیت پلن رایگان، محدودیت باید شفاف اعلام و گزینه حذف/محدودسازی قابلیت بررسی شود؛ نباید کیفیت غیرواقعی وعده داده شود.

## 7. اقدام‌های بعدی — بدون شروع زودهنگام پیاده‌سازی

1. تکمیل و عبور Gate A امنیت مقصد قبل از هر outbound TCP.
2. طراحی ماتریس benchmark برای WebSocket/TCP در شبکه‌های هدف.
3. مقایسه مسیرهای ممکن Cloudflare با پروتکل‌های transport، بدون فرض برتری یک گزینه.
4. ارزیابی reconnect، backpressure و graceful shutdown در تست محلی.
5. ارزیابی DO hibernation فقط برای کنترل/session metadata و محاسبه دقیق سهمیه رایگان.
6. ایجاد آزمون‌های کیفیت و capacity در CI که به هیچ منبع Cloudflare واقعی متصل نشوند.
7. پس از اثبات امنیت و عملکرد، انتخاب کوچک‌ترین prototype قابل اندازه‌گیری؛ سپس تصمیم برای گام بعد.

## 8. منابع رسمی بررسی‌شده

- Workers Placement: https://developers.cloudflare.com/workers/configuration/placement/
- Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- Workers TCP sockets: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- Workers WebSockets: https://developers.cloudflare.com/workers/runtime-apis/websockets/
- Durable Objects WebSockets: https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- Durable Objects pricing: https://developers.cloudflare.com/durable-objects/platform/pricing/
- Durable Objects lifecycle: https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
- Cloudflare WebSockets network compatibility: https://developers.cloudflare.com/network/websockets/
- Argo Smart Routing: https://developers.cloudflare.com/argo-smart-routing/

## 9. وضعیت

این سند اصل تحقیق و معیار ارزیابی عملکرد را ثبت می‌کند. هیچ قابلیت Data Plane جدیدی فعال نشده و هیچ منبع Cloudflare تغییر نکرده است. کیفیت نهایی هنوز اندازه‌گیری و اثبات نشده است.
