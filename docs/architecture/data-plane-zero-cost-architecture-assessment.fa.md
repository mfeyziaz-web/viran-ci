# ارزیابی و پیشنهاد معماری Data Plane با قید هزینه صفر

**تاریخ بررسی:** 2026-12-09  
**شاخه:** `develop`  
**وضعیت:** معماری آزمایشی WebSocket/TCP در تاریخ 2026-12-09 با تأیید کاربر تصویب شد؛ عرضه عمومی یا فروش هنوز ممنوع و منوط به عبور Gateهاست.  
**قید اصلی محصول:** معماری اصلی باید بدون Worker Paid، Spectrum پولی، VPS یا سرویس دائماً پولی قابل اجرا باشد.  
**مرز:** این سند هیچ کد، Migration، Secret، Binding، Worker یا منبع Cloudflare را تغییر نمی‌دهد.

## ۱. نتیجه اجرایی

با توجه به مستندات فعلی Cloudflare، دو مسیر Cloudflare-native باید از هم تفکیک شوند:

1. **ورودی مستقیم TCP به Worker از طریق Spectrum و `connect()`:** برای پلن Free قابل استفاده نیست. Worker-origin Spectrum فقط برای Zoneهای Pro و Business (یک برنامه و یک پورت TCP در هر Zone، بدون Spectrum Enterprise) یا Enterprise دارای Spectrum Enterprise در دسترس است. بنابراین این مسیر با قید هزینه صفر سازگار نیست.
2. **ورودی HTTPS/WebSocket به Worker از طریق دامنه Proxied و خروجی TCP با `cloudflare:sockets`:** از نظر APIهای Worker می‌تواند بدون Spectrum، یک prototype محدود TCP-only را ممکن کند. این مسیر هنوز در VIRAN پیاده‌سازی نشده و کیفیت، ظرفیت و دوام آن باید در Runtime واقعی سنجیده شود.

**پیشنهاد:** برای مرحله آزمایشی صفرهزینه، یک Worker مبتنی بر WebSocket روی HTTP/HTTPS ورودی و TCP Socket خروجی را به‌عنوان تنها گزینه داخلی Cloudflare بررسی کنیم. این پیشنهاد به معنی تأیید برای فروش یا ادعای VPN کامل نیست. UDP، WireGuard و دسترسی مستقیم TCP ورودی در این مسیر پشتیبانی‌شده فرض نمی‌شوند.

## ۲. مقایسه گزینه‌ها

| معیار | Worker WebSocket → outbound TCP | Spectrum TCP → Worker connect | Data Plane خارجی |
|---|---|---|---|
| ورودی | HTTPS Upgrade / WebSocket | TCP مستقیم | وابسته به Provider |
| پلن Free Cloudflare | APIهای پایه قابل استفاده؛ نیازمند آزمون | پشتیبانی نمی‌شود | به سرویس بیرونی وابسته |
| خروجی TCP | بله، با `cloudflare:sockets` و محدودیت مقصد | بله، از Worker/Backend | معمولاً بله |
| UDP | در این طرح پشتیبانی نمی‌شود | Spectrum UDP در Free موجود نیست | وابسته به Provider |
| WireGuard | خیر | صرفاً TCP ورودی به‌تنهایی WireGuard UDP را فراهم نمی‌کند | در صورت پشتیبانی Provider |
| هزینه ثابت | می‌تواند صفر بماند، در محدوده Free | نیازمند حداقل Pro/Business و هزینه‌های مربوط | معمولاً هزینه یا Free-tier غیرقابل‌اتکا |
| پیچیدگی عملیاتی | متوسط تا زیاد | متوسط، اما خارج از قید هزینه | زیاد؛ مدیریت سرویس خارجی |
| وضعیت در VIRAN | فقط اجزای parser/ingestion موجود؛ relay وجود ندارد | پیاده‌سازی نشده و برای Free نامجاز از نظر هزینه | Provider متصل مشاهده نشده |

## ۳. گزینه پیشنهادی: WebSocket ورودی و TCP خروجی

### مسیر داده هدف

`Client (VLESS over WebSocket/TLS)`
→ `Cloudflare proxied HTTPS endpoint`
→ `Worker fetch() + WebSocketPair`
→ `VLESS authentication and strict destination policy`
→ `cloudflare:sockets connect()`
→ `Public TCP destination`

داده پاسخ از TCP Socket به WebSocket و سپس به Client بازگردانده می‌شود.

این مسیر از دو قابلیت مجزا استفاده می‌کند:
- Cloudflare پشتیبانی WebSocket proxied را روی دامنه‌های proxied فراهم می‌کند.
- Workers TCP Sockets امکان اتصال خروجی TCP را با `connect()` فراهم می‌کند.

این قابلیت‌ها در مستندات رسمی موجودند، اما مستندات به‌تنهایی عملکرد یک VPN relay یا سازگاری آن با همه کلاینت‌ها را اثبات نمی‌کنند.

### محدودیت‌های قطعی و مهم

1. **TCP-only:** این طرح UDP، QUIC tunneling عمومی یا WireGuard را ارائه نمی‌کند.
2. **مقصدهای محدود:** Gate A فعلی VIRAN فقط پورت‌های 80 و 443 را اجازه می‌دهد. تا تکمیل ممیزی امنیتی مقصد و DNS، این محدودیت نباید گسترش یابد.
3. **مقصدهای ممنوع:** اتصال خروجی به Cloudflare IP ranges، localhost و private networkها مسدود است. اتصال Worker به IPهای Cloudflare نباید دور زده شود.
4. **سقف پلن Free:** مستندات جاری Workers Free شامل 100,000 درخواست در روز، 10 ms CPU برای هر درخواست، 128 MB حافظه، 50 subrequest و حداکثر 6 اتصال خروجی هم‌زمان در مرحله انتظار برای response headers است. این اعداد ظرفیت قابل‌فروش یا تعداد کاربران هم‌زمان را تعیین نمی‌کنند.
5. **دوام اتصال:** HTTP-triggered Worker تا وقتی کلاینت متصل است محدودیت سخت مدت اجرای عمومی ندارد، اما Runtime update می‌تواند اتصال WebSocket را پس از دوره تخلیه حداکثر 20 دقیقه‌ای قطع کند؛ crash و فشار منابع نیز می‌تواند زودتر قطع کند. Reconnect و بازیابی session اجباری‌اند.
6. **CPU و backpressure:** پردازش هر پیام و کپی chunkها هزینه CPU دارد. اندازه chunk، صف‌های خواندن/نوشتن، backpressure و تعداد sessionها باید benchmark شوند.
7. **IP و ISP:** Cloudflare تضمین نمی‌کند IPهای اشتراکی آن توسط همه ISPها یا کشورها مسدود نشده باشند. هیچ ادعای پینگ پایین یا دسترسی همگانی مجاز نیست.
8. **محدودیت‌های محصولی:** 100,000 درخواست روزانه سقف invocation است، نه سقف بایت مصرفی. هزینه صفر بودن یک prototype به معنی تضمین رایگان بودن بار نامحدود نیست.

## ۴. چرا Spectrum مستقیم انتخاب نمی‌شود؟

مستندات Cloudflare برای Worker-origin Spectrum صریح‌اند:
- Free Zone پشتیبانی نمی‌شود.
- Pro و Business بدون Spectrum Enterprise حداکثر یک Worker-origin TCP application روی یک پورت دارند.
- UDP در Free در دسترس نیست.
- Worker-origin Spectrum در حال حاضر Public Beta است.

بنابراین Spectrum مسیر قابل انتخاب برای معماری اصلی صفرهزینه نیست. ارتقا به Pro/Business یا خرید Spectrum بدون تصمیم صریح کاربر و ارزیابی هزینه انجام نمی‌شود.

## ۵. چرا فعلاً Data Plane خارجی انتخاب نمی‌شود؟

یک Data Plane خارجی می‌تواند پروتکل‌ها و transportهای بیشتری فراهم کند، اما:
- معمولاً به VPS، Container یا سرویس میزبانی دائمی نیاز دارد؛
- هزینه و مدیریت uptime، patching، network, abuse و security به VIRAN اضافه می‌کند؛
- Free-tierهای میزبان‌های خارجی را نمی‌توان به‌عنوان زیرساخت رایگان پایدار یا ظرفیت فروش تضمین کرد؛
- برخلاف قید صفرهزینه فعلی کاربر است، مگر اینکه بعداً صریحاً تغییر کند.

این گزینه به‌عنوان مسیر آینده/اختیاری حفظ می‌شود، نه وابستگی معماری اصلی.

## ۶. دامنه MVP پیشنهادی

اگر گزینه WebSocket/TCP تصویب شود، MVP فقط این موارد را هدف می‌گیرد:

- VLESS over WebSocket روی HTTPS.
- احراز هویت واقعی هر مشتری و اتصال credential به Subscription/Assignment/Lease.
- TCP relay دوطرفه با `cloudflare:sockets`.
- Destination policy فعلی: فقط پورت‌های 80 و 443 و deny-list موجود؛ هیچ bypass.
- شمارش دقیق بایت Upload/Download در نقطه relay، پیش از هر buffer یا transform.
- شمارنده‌های durable با batch idempotency و recovery بعد از restart.
- session identity پایدار و sequence semantics یکسان.
- قطع session با پایان زمان/حجم و جلوگیری از overrun تا حدی که نقطه اندازه‌گیری و enforcement آن اثبات شود.
- Final Watermark فقط بعد از تضمین بستن stream و اثبات sequence/counters.
- Reconnect و backoff برای runtime updates و قطع ناگهانی.

این MVP **جایگزین UDP، WireGuard یا VPN کامل چندپروتکلی نیست** و نباید چنین معرفی شود.

## ۷. Gateهای اجباری پیش از هر عرضه

### Gate DP-1 — امکان‌سنجی محلی/Runtime
- تست WebSocket handshake واقعی روی Worker test environment.
- تست اتصال outbound TCP به مقصد آزمایشی مجاز روی پورت 80 و 443.
- relay دوطرفه با chunkهای کوچک/بزرگ و backpressure.
- آزمون half-close، reset، timeout، client disconnect و upstream failure.
- آزمون parser VLESS در جریان واقعی؛ نه صرفاً parsing header مستقل.

### Gate DP-2 — امنیت
- احراز هویت واقعی credential و جلوگیری از جعل subscription/assignment.
- DNS resolution امن، pinning و جلوگیری از DNS rebinding پیش از پشتیبانی hostname.
- جلوگیری از SSRF و دسترسی به شبکه‌های خصوصی/داخلی.
- محدودیت connection و byte grants پیش از بازکردن مقصد.
- secret/key مستقل Producer و طرح امضای گزارش؛ هنوز الگوریتم نهایی نشده است.

### Gate DP-3 — حسابداری
- شمارش Upload و Download از دو جریان واقعی.
- دوام شمارنده پس از crash و runtime restart.
- batch retry، duplicate، sequence gap و reconciliation.
- Watermark نهایی و آزادسازی رزرو فقط پس از اثبات completeness.
- آزمون سقف حجم/زمان و race میان usage و revoke/expiry.

### Gate DP-4 — کیفیت و هزینه
- آزمون چند ISP و شبکه ثابت/موبایل در زمان‌های مختلف.
- RTT p50/p90/p95، jitter، packet loss، throughput و reconnect.
- آزمون هم‌زمانی و CPU در پلن Free.
- سنجش درخواست روزانه و رفتار در سقف 100,000 درخواست.
- توقف پذیرش کاربر جدید قبل از نقض quota یا ایجاد رفتار حسابداری نامطمئن.

تا عبور از تمام Gateها، فروش واقعی و Provisioning باید غیرفعال بماند.

## ۸. تصمیم پیشنهادی برای تصویب

**گزینه پیشنهادی:** مسیر مرحله‌ای صفرهزینه:
1. Control Plane، Telegram Bot، D1 و DO روی Cloudflare Free باقی بمانند.
2. فقط یک prototype محدود TCP-only از طریق WebSocket ورودی و outbound TCP ساخته شود.
3. Spectrum، Worker Paid، VPS و سرویس خارجی وارد معماری پایه نشوند.
4. UDP و WireGuard خارج از دامنه این MVP بمانند.
5. اگر benchmark یا محدودیت فنی نشان دهد کیفیت و پایداری کافی نیست، به‌جای وعده عملکرد غیرواقعی، Data Plane خارجی فقط با تصمیم جدید و پذیرش هزینه بررسی شود.

**وضعیت تصمیم:** پیشنهاد برای تصویب کاربر؛ هنوز هیچ runtime یا resource تغییر نکرده است.

## ۹. منابع رسمی

- Workers WebSockets: https://developers.cloudflare.com/workers/runtime-apis/websockets/
- WebSockets on proxied domains: https://developers.cloudflare.com/network/websockets/
- Workers TCP sockets: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- Workers inbound TCP / connect handler: https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/
- Spectrum Worker-origin routing: https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/
- Spectrum plan availability: https://developers.cloudflare.com/spectrum/protocols-per-plan/
- Cloudflare ISP blocking limitations: https://developers.cloudflare.com/support/troubleshooting/general-troubleshooting/potential-isp-blocking/

## ۱۰. مرز تغییرات

این سند صرفاً ارزیابی و پیشنهاد است. هیچ کد، تست، Migration، Trigger، Wrangler config، Secret، Binding، Worker، D1، DO، KV، R2، Route، Zone یا deployment تغییر نکرده است.


## ۱۱. ثبت تصویب

کاربر در تاریخ 2026-12-09 مسیر آزمایشی داخلی Cloudflare شامل WebSocket ورودی و TCP Socket خروجی را به‌عنوان مسیر اصلی prototype صفرهزینه تصویب کرد. این تصویب شامل Spectrum، Worker Paid، VPS، Data Plane خارجی، UDP یا WireGuard نیست. تصویب معماری مجوز Deploy یا تغییر منابع Cloudflare محسوب نمی‌شود. گام بعدی فقط Gate DP-1 در محیط محلی/آزمایشی است؛ هیچ اتصال به منابع واقعی Cloudflare یا ترافیک مشتری مجاز نیست.
