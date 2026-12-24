# مقایسه معماری Data Plane برای VIRAN

تاریخ بررسی: 2026-12-09  
مخزن: `mfeyziaz-web/viran`  
شاخه: `develop`

## خلاصه تصمیم

Cloudflare Workers می‌تواند برای یک مسیر محدود VLESS روی WebSocket با مقصد TCP، از نظر فنی گزینه قابل آزمایش باشد؛ بنابراین گزاره «Data Plane روی Cloudflare ناممکن است» درست نیست.

اما اجرای یک VPN عمومی با پشتیبانی کامل TCP و UDP، در معماری صرفاً Workers و پلن Free، قابل تأیید نیست. ورودی TCP خام به Worker به Spectrum وابسته است و Worker-origin در Free در دسترس نیست؛ UDP نیز در API خروجی socketهای Workers پشتیبانی مستقیم مستندی ندارد.

پیشنهاد معماری مرحله‌ای:

1. برای MVP کم‌هزینه، یک Worker WebSocket/TCP محدود را به‌عنوان گزینه آزمایشی بررسی کنیم؛ نه به‌عنوان سرویس کامل و تضمین‌شده.
2. اگر محصول به UDP، پروتکل‌های عمومی یا پایداری عملیاتی بالاتر نیاز دارد، Data Plane مستقل خارجی را به‌عنوان مسیر اصلی ارزیابی کنیم و VIRAN را Control Plane نگه داریم.
3. Cloudflare Containers گزینه میانی برای اجرای برنامه Linux است، اما Workers Paid و هزینه مصرف Container لازم دارد؛ مسیر دسترسی ورودی و UDP باید جداگانه اثبات شود.
4. هیچ مسیر انتخابی تا پیش از integration test، benchmark و تست crash/recovery نباید قابلیت production یا Final Watermark تلقی شود.

## گزینه A — Worker WebSocket با خروجی TCP

### شکل معماری

```text
VLESS Client
    |
    | TLS + WebSocket (HTTP Upgrade)
    v
Cloudflare HTTP Proxy
    |
    v
VIRAN Data Plane Worker
    |-- Authenticate customer / subscription
    |-- Parse VLESS TCP request
    |-- Open outbound TCP socket
    |-- Relay client -> destination
    |-- Relay destination -> client
    |-- Count upload and download bytes
    |-- Persist checkpoints / emit usage batches
    v
Destination TCP service
```

### آنچه Cloudflare مستند کرده است

- Workers می‌توانند WebSocket ورودی را با `WebSocketPair` بپذیرند و پیام‌های دوطرفه را مدیریت کنند.
- Workers می‌توانند با `connect()` سوکت TCP خروجی بسازند.
- در Workers Free سقف CPU هر invocation برابر 10ms و سهمیه درخواست 100,000 در روز است؛ Paid حداقل 5 دلار در ماه است و سهمیه‌های بالاتری دارد.
- هر WebSocket Upgrade به‌عنوان یک درخواست ورودی محاسبه می‌شود؛ پیام‌های WebSocket به‌تنهایی درخواست جدید محسوب نمی‌شوند.
- حداکثر اندازه پیام WebSocket دریافتی 32 MiB است.
- اتصال‌های WebSocket ممکن است در اثر restart/crash یا پایان grace period به‌روزرسانی runtime قطع شوند؛ client باید reconnect و بازیابی session را پشتیبانی کند.
- API خروجی TCP محدودیت‌های خودش را دارد؛ از جمله منع اتصال خروجی به IP rangeهای Cloudflare.

### مزایا

- برای مسیر VLESS روی WebSocket، به ورودی خام TCP/Spectrum نیاز ندارد.
- می‌تواند با دامنه HTTPS و WebSocket کار کند.
- می‌تواند از بخشی از کد parser فعلی VLESS استفاده کند.
- در شروع، زیرساخت سرور Linux جداگانه نمی‌خواهد.
- برای MVP محدود TCP، کم‌هزینه‌ترین مسیر قابل آزمایش است.

### محدودیت‌ها و ریسک‌ها

- این مسیر UDP عمومی را فراهم نمی‌کند.
- Worker فعلی VIRAN هنوز WebSocket proxy، TCP relay یا شمارش واقعی بایت ندارد؛ parser موجود به‌تنهایی کافی نیست.
- اندازه‌گیری باید در نقطه relay و برای هر دو جهت انجام شود؛ شمارش اندازه پیام‌های protocol یا header به‌جای بایت واقعی عبوری کافی نیست.
- backpressure، نیمه‌بسته‌شدن اتصال، timeout، قطع ناگهانی، DNS، مقصدهای ممنوع و جلوگیری از SSRF باید طراحی شوند.
- 10ms CPU در Free ممکن است برای پردازش سنگین/تعداد زیاد پیام‌ها محدودکننده باشد؛ باید با ترافیک واقعی benchmark شود.
- اتصال بلندمدت در برابر runtime restart مصون نیست.
- Final Watermark فقط زمانی قابل صدور است که runtime بتواند بعد از توقف قطعی relay، همه شمارنده‌ها را flush و durable کند و تضمین کند batch دیگری برای همان epoch تولید نمی‌شود.

### هزینه

- Free: 100,000 درخواست روزانه و 10ms CPU برای هر invocation؛ مناسب آزمایش اولیه با بار محدود.
- Paid: حداقل 5 دلار در ماه؛ 10 میلیون درخواست و 30 میلیون CPU milliseconds در allotment پایه ماهانه، سپس هزینه اضافه طبق جدول رسمی.
- مستندات Workers Paid می‌گوید برای data transfer/egress و throughput هزینه جداگانه‌ای دریافت نمی‌شود؛ اما این موضوع جایگزین محدودیت‌های فنی، abuse policy یا تضمین کیفیت شبکه نیست.

منابع رسمی:
- https://developers.cloudflare.com/workers/runtime-apis/websockets/
- https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/workers/platform/pricing/

## گزینه B — Cloudflare Spectrum و ورودی TCP مستقیم

### قابلیت

Spectrum می‌تواند TCP و UDP را در Layer 4 عبور دهد. از نوامبر 2026، Worker-origin برای TCP در Public Beta عرضه شده است و Worker می‌تواند `connect()` را برای دریافت اتصال ورودی پیاده‌سازی کند.

### محدودیت پلن

- Free zone برای Spectrum Worker-origin پشتیبانی نمی‌شود.
- Pro و Business بدون Spectrum Enterprise فقط یک Worker-origin app در هر zone و فقط روی یک TCP port دارند.
- UDP در جدول پروتکل‌های Spectrum برای Pro و Business در دسترس نیست؛ custom TCP/UDP به Enterprise و add-on مربوط نیاز دارد.
- Worker-origin در این beta فقط TCP و یک port را می‌پذیرد؛ port range پشتیبانی نمی‌شود.

### نتیجه

این گزینه برای فرض «کاملاً رایگان و چندپروتکلی» مناسب نیست. حتی با فعال شدن TCP، محدودیت port و نبود UDP در پلن‌های پایین‌تر باقی می‌ماند.

منابع رسمی:
- https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/
- https://developers.cloudflare.com/spectrum/protocols-per-plan/
- https://developers.cloudflare.com/spectrum/reference/configuration-options/

## گزینه C — Cloudflare Containers

Containers اجرای برنامه‌های Linux و runtimeهای متنوع را در کنار Workers ممکن می‌کنند و برای برنامه‌های موجودی که filesystem یا runtime خاص لازم دارند مناسب‌اند.

### مزایا

- امکان بررسی اجرای یک data-plane engine موجود در محیط Linux، بدون نگهداری VPS سنتی.
- scale-to-zero و شروع بر اساس تقاضا.
- امکان اتصال و مدیریت از Worker و استفاده از Control Plane فعلی VIRAN.

### محدودیت‌ها

- Containers فقط روی Workers Paid عرضه شده‌اند.
- مصرف vCPU، حافظه و disk جداگانه محاسبه می‌شود؛ رایگان نیست.
- اجرای Container به‌تنهایی مسئله public ingress، پورت‌ها، UDP، durability و accounting per customer را حل نمی‌کند.
- نمونه رسمی inbound TCP/gRPC برای Container از مسیر Spectrum Worker-origin است؛ پس محدودیت‌های پلن Spectrum باید در طراحی لحاظ شود.
- باید با یک prototype واقعی ثابت شود که data-plane engine انتخابی، process lifecycle، networking، port exposure، UDP و مصرف پایدار را در این محیط پشتیبانی می‌کند.

### نتیجه

گزینه میانی و قابل تحقیق است، اما فعلاً نباید آن را راه‌حل آماده یا رایگان فرض کرد.

منابع رسمی:
- https://developers.cloudflare.com/containers/
- https://developers.cloudflare.com/containers/platform/pricing/
- https://developers.cloudflare.com/changelog/post/2026-11-19-inbound-tcp/

## گزینه D — Data Plane مستقل خارجی

### شکل معماری

```text
Telegram Customer / Admin
          |
          v
VIRAN Control Plane (Cloudflare)
  - Accounts / Workers inventory
  - Subscription / wallet / orders
  - Allocation / lease / expiry
  - Provider registry
          |
          | signed provisioning / control API
          v
External Data Plane Node
  - VLESS / Trojan / Shadowsocks / WireGuard (as selected)
  - Per-customer authentication
  - Real traffic counters (up/down)
  - Durable stream/epoch state
  - Finalization and signed usage reports
          |
          v
Customer Internet Traffic
          |
          v
VIRAN signed usage ingestion -> D1 reconciliation
```

### مزایا

- آزادی بیشتر برای انتخاب runtime بالغ و پروتکل‌های TCP/UDP.
- شمارش per-client و lifecycle اتصال در سطح خود data-plane engine.
- جداسازی روشن Control Plane از مسیر پرترافیک.
- امکان انتخاب موقعیت جغرافیایی و ظرفیت متناسب با کیفیت شبکه.

### هزینه‌ها و ریسک‌ها

- نیازمند سرور یا سرویس محاسباتی خارجی با هزینه ماهانه یا مصرفی است.
- نگهداری سیستم‌عامل، patch، firewall، monitoring، ظرفیت و failover لازم است.
- اگر اتصال مستقیم باشد، IP مبدأ ممکن است برای مشتری قابل مشاهده شود؛ پنهان‌سازی پشت Cloudflare برای TCP/UDP معمولاً نیازمند محصول/پلن مناسب Spectrum یا معماری شبکه جداگانه است.
- هر node باید credential مستقل، identity پایدار، durable counters، گزارش امضاشده و تست crash/recovery داشته باشد.
- هزینه واقعی به ترافیک، location، bandwidth، IP و provider وابسته است و بدون تعیین این موارد قابل برآورد دقیق نیست.

### نتیجه

برای محصولی که نهایتاً باید TCP و UDP و چند پروتکل را با کنترل دقیق حجم ارائه کند، این گزینه از نظر آزادی فنی مسیر قوی‌تری است؛ اما با هدف زیرساخت کاملاً رایگان سازگار نیست.

## مقایسه تصمیم‌ساز

| معیار | A: Worker WS/TCP | B: Spectrum TCP | C: Containers | D: External node |
|---|---|---|---|---|
| شروع با Free | آزمایشی ممکن | خیر | خیر | وابسته به ارائه‌دهنده |
| TCP | بله، از WS به outbound TCP | بله، با محدودیت plan | باید prototype شود | بله، بسته به engine |
| UDP | خیر در این طراحی | فقط پلن‌های واجد شرایط Enterprise | باید prototype شود | معمولاً قابل پشتیبانی |
| Linux runtime | خیر | خیر، Worker runtime | بله | بله |
| اندازه‌گیری واقعی per-client | باید ساخته شود | باید ساخته شود | باید پیاده/متصل شود | وابسته به engine |
| Final Watermark | باید ساخته و اثبات شود | باید ساخته و اثبات شود | باید ساخته و اثبات شود | باید ساخته و اثبات شود |
| هزینه ثابت | صفر در Free تا سقف‌ها | پلن/افزونه لازم | Workers Paid از 5 دلار + مصرف Container | هزینه node |
| تناسب با MVP TCP | مناسب برای آزمایش | ضعیف‌تر به علت plan/port | قابل تحقیق | مناسب |
| تناسب با محصول TCP+UDP | ناکافی | فقط با طرح Enterprise | نامشخص تا prototype | قوی‌تر |

## پیشنهاد برای VIRAN

پیشنهاد من انتخاب یک معماری مرحله‌ای است، نه تعهد فوری به یکی از مسیرهای گران یا محدود:

### فاز 1 — Prototype محدود Cloudflare Worker

فقط VLESS over WebSocket با مقصد TCP، بدون UDP و بدون ادعای production.

معیارهای پذیرش:
1. WebSocket handshake صحیح و رد مسیرهای نامعتبر.
2. احراز هویت subscription و تطبیق assignment/lease قبل از اتصال مقصد.
3. relay واقعی در دو جهت با backpressure.
4. شمارش دقیق bytesUp و bytesDown در مرز داده عبوری.
5. محدودیت حجم و زمان در حین اتصال، نه فقط هنگام ساخت کانفیگ.
6. قطع دسترسی در expiry/revoke.
7. گزارش‌های افزایشی با sequence و idempotency.
8. checkpoint پایدار و رفتار uncertain پس از crash.
9. finalization فقط پس از اثبات پایان relay و flush تمام counters.
10. تست فشار و سنجش latency/throughput در شبکه‌های واقعی هدف.

### فاز 2 — تصمیم درباره UDP و مقیاس

اگر فاز 1 کیفیت و هزینه قابل قبول داشت، Worker WS/TCP می‌تواند Provider اول VIRAN باشد. اگر UDP یا محدودیت کیفیت/پایداری مانع شد، Provider خارجی یا Container-based را با benchmark واقعی انتخاب می‌کنیم.

### فاز 3 — اتصال به Final Watermark

فقط پس از اثبات producer:
- stream/epoch identity مستقل؛
- credential مستقل برای هر source instance؛
- sequence بدون gap؛
- final sequence و cumulative counters؛
- منع batch پس از final؛
- durability و crash recovery؛
- reconciliation و release ledger اتمیک.

تا قبل از عبور از فاز 1، هرگونه آزادسازی خودکار رزرو بر اساس نبود گزارش یا بسته‌شدن اتصال ممنوع باقی می‌ماند.

## وضعیت تصمیم

این سند یک توصیه معماری است، نه مجوز اجرای فاز 1. هنوز هیچ Data Plane انتخاب یا deploy نشده است.

هیچ کد اجرایی، Migration، تنظیمات Wrangler، منبع Cloudflare، secret، binding یا deployment در این مرحله تغییر نکرده است.
