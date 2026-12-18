#define _DARWIN_C_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <libgen.h>
#include <limits.h>
#include <math.h>
#include <sqlite3.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <zstd.h>
#ifdef __aarch64__
#include <arm_neon.h>
#endif

#ifndef SESSIONS_VERSION
#define SESSIONS_VERSION "1.0.0"
#endif

#define INDEX_SCHEMA_VERSION "2"
#define LIVE_ROOTS_VERSION "v3-chatgpt-work-2"
#define INDEX_CODE_VERSION "v2-fts5-dual"
#define BUDGET_BYTES (1024LL * 1024LL * 1024LL)
#define MAX_TOKEN_LEN 64
#define MAX_UNIX_SOCKET_PATH 96
#define START_WAIT_MS 2000
#define STALE_LOCK_MS 5000
#define SYNC_COOLDOWN_MS 1000.0
#define LISTED_LIMIT 5

static const char *HELP_TEXT =
    "Agent Sessions\n"
    "\n"
    "Usage:\n"
    "  sessions                         print the active-session snapshot\n"
    "  sessions list [-n 20] [claude|codex|pi|agy|chatgpt] [--json]\n"
    "  sessions find <term>... [--since 7d|24h|2026-11-01] [--until ...] [--tool claude,codex,pi,agy,chatgpt]\n"
    "                [--cwd <path>] [--sort relevance|time] [--self] [-n 20] [--json]\n"
    "  sessions show <id-prefix> [--json]\n"
    "  sessions show <id-prefix> <term>... [-C 2] [--chars 300] [-n 8] [--json]\n"
    "  sessions show <id-prefix> --at [<thread>:]<n>[-<m>] [-C 0] [--chars 300] [--json]\n"
    "  sessions sync [chatgpt] [--force] [--limit N] [--quiet] [--json]\n"
    "  sessions index [--status | --rebuild | --optimize] [--json]\n"
    "  sessions star <id-prefix> [note]\n"
    "  sessions unstar <id-prefix>\n"
    "  sessions stars\n"
    "  sessions dash [--no-open]\n"
    "  sessions dash --stop\n"
    "\n"
    "find:  every term must occur in the Session (meta fields, tool calls and output,\n"
    "       child threads included); case-insensitive literal substrings. Results\n"
    "       rank by BM25F relevance + tier + recency by default (--sort time for\n"
    "       time-within-tier order), with ★ for title/note/first-message/user hits.\n"
    "       The calling Session (CLAUDE_CODE_SESSION_ID or ANTIGRAVITY_CONVERSATION_ID)\n"
    "       is left out unless --self. A bare --since/--until date is a local day;\n"
    "       --until includes that day.\n"
    "show:  with terms, prints only windows around hits; --at reads a range by\n"
    "       ordinal, in a child thread with <thread>:. --chars 0 keeps text whole.\n"
    "index: inspect, rebuild, or optimize the local SQLite FTS5 search index.\n"
    "-v     print every source diagnostic to stderr (default: errors only)\n"
    "-h, --help anywhere prints this help\n";

/* ==================== Dynamic String Buffer ==================== */

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} StrBuf;

static void sb_init(StrBuf *sb) {
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static void sb_free(StrBuf *sb) {
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static void sb_reserve(StrBuf *sb, size_t extra) {
    if (sb->len + extra + 1 <= sb->cap) return;
    size_t ncap = sb->cap ? sb->cap * 2 : 256;
    while (ncap < sb->len + extra + 1) ncap *= 2;
    char *nd = (char *)realloc(sb->data, ncap);
    if (!nd) _exit(1);
    sb->data = nd;
    sb->cap = ncap;
}

static void sb_append_mem(StrBuf *sb, const char *s, size_t n) {
    sb_reserve(sb, n);
    if (n > 0) memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

static void sb_append_str(StrBuf *sb, const char *s) {
    if (!s) return;
    sb_append_mem(sb, s, strlen(s));
}

static void sb_append_char(StrBuf *sb, char c) {
    sb_reserve(sb, 1);
    sb->data[sb->len++] = c;
    sb->data[sb->len] = '\0';
}

static void sb_append_json_str(StrBuf *sb, const char *s) {
    sb_append_char(sb, '"');
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            unsigned char c = *p;
            if (c == '"') sb_append_mem(sb, "\\\"", 2);
            else if (c == '\\') sb_append_mem(sb, "\\\\", 2);
            else if (c == '\b') sb_append_mem(sb, "\\b", 2);
            else if (c == '\f') sb_append_mem(sb, "\\f", 2);
            else if (c == '\n') sb_append_mem(sb, "\\n", 2);
            else if (c == '\r') sb_append_mem(sb, "\\r", 2);
            else if (c == '\t') sb_append_mem(sb, "\\t", 2);
            else if (c < 0x20) {
                char buf[8];
                snprintf(buf, sizeof(buf), "\\u%04x", c);
                sb_append_mem(sb, buf, 6);
            } else {
                sb_append_char(sb, (char)c);
            }
        }
    }
    sb_append_char(sb, '"');
}

static char *xstrdup(const char *s) {
    if (!s) return strdup("");
    char *r = strdup(s);
    if (!r) _exit(1);
    return r;
}

static char *xstrndup(const char *s, size_t n) {
    char *r = (char *)malloc(n + 1);
    if (!r) _exit(1);
    memcpy(r, s, n);
    r[n] = '\0';
    return r;
}

/* ==================== Time & Path Utilities ==================== */

static double now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (double)tv.tv_sec * 1000.0 + (double)tv.tv_usec / 1000.0;
}

static double stat_mtime_ms(const struct stat *st) {
    return (double)st->st_mtimespec.tv_sec * 1000.0 + (double)st->st_mtimespec.tv_nsec / 1e6;
}

static double stat_ctime_ms(const struct stat *st) {
    return (double)st->st_ctimespec.tv_sec * 1000.0 + (double)st->st_ctimespec.tv_nsec / 1e6;
}

static const char *get_home_dir(void) {
    const char *snap_real = getenv("SNAP_REAL_HOME");
    const char *home = getenv("HOME");
    const char *snap_data = getenv("SNAP_USER_DATA");
    if (snap_real && snap_real[0] && home && snap_data && strcmp(home, snap_data) == 0) {
        return snap_real;
    }
    if (home && home[0]) return home;
    return NULL;
}

static void get_data_dir(const char *home, char *out, size_t out_sz) {
    snprintf(out, out_sz, "%s/.local/share/session-snapshots", home);
}

static void resolve_core_path(const char *argv0, char *out, size_t out_sz) {
    const char *override = getenv("SESSIONS_CORE_BIN");
    if (override && override[0]) {
        snprintf(out, out_sz, "%s", override);
        return;
    }
    char resolved[PATH_MAX];
    if (argv0 && realpath(argv0, resolved)) {
        char copy[PATH_MAX];
        snprintf(copy, sizeof(copy), "%s", resolved);
        char *dir = dirname(copy);
        snprintf(out, out_sz, "%s/sessions-core", dir);
        if (access(out, X_OK) == 0) return;
    }
    const char *home = get_home_dir();
    if (home) {
        snprintf(out, out_sz, "%s/.local/bin/sessions-core", home);
        if (access(out, X_OK) == 0) return;
    }
    snprintf(out, out_sz, "sessions-core");
}

static void exec_core(const char *core_path, int argc, char **argv) {
    char **nargv = (char **)malloc((size_t)(argc + 1) * sizeof(char *));
    if (!nargv) _exit(1);
    nargv[0] = (char *)core_path;
    for (int i = 1; i < argc; i++) nargv[i] = argv[i];
    nargv[argc] = NULL;
    execv(core_path, nargv);
    execvp(core_path, nargv);
    fprintf(stderr, "无法执行 %s: %s\n", core_path, strerror(errno));
    _exit(127);
}

/* ==================== UTF-8 & String Helpers ==================== */

static uint32_t utf8_next(const char *s, size_t len, size_t *pos) {
    if (*pos >= len) return 0;
    unsigned char c = (unsigned char)s[*pos];
    if (c < 0x80) {
        (*pos)++;
        return c;
    }
    if ((c & 0xE0) == 0xC0 && *pos + 1 < len) {
        uint32_t cp = ((uint32_t)(c & 0x1F) << 6) | (s[*pos + 1] & 0x3F);
        *pos += 2;
        return cp;
    }
    if ((c & 0xF0) == 0xE0 && *pos + 2 < len) {
        uint32_t cp = ((uint32_t)(c & 0x0F) << 12) | ((uint32_t)(s[*pos + 1] & 0x3F) << 6) | (s[*pos + 2] & 0x3F);
        *pos += 3;
        return cp;
    }
    if ((c & 0xF8) == 0xF0 && *pos + 3 < len) {
        uint32_t cp = ((uint32_t)(c & 0x07) << 18) | ((uint32_t)(s[*pos + 1] & 0x3F) << 12) |
                      ((uint32_t)(s[*pos + 2] & 0x3F) << 6) | (s[*pos + 3] & 0x3F);
        *pos += 4;
        return cp;
    }
    (*pos)++;
    return 0xFFFD;
}

static void sb_append_utf8(StrBuf *sb, uint32_t cp) {
    if (cp < 0x80) {
        sb_append_char(sb, (char)cp);
    } else if (cp < 0x800) {
        char b[2] = {(char)(0xC0 | (cp >> 6)), (char)(0x80 | (cp & 0x3F))};
        sb_append_mem(sb, b, 2);
    } else if (cp < 0x10000) {
        char b[3] = {(char)(0xE0 | (cp >> 12)), (char)(0x80 | ((cp >> 6) & 0x3F)), (char)(0x80 | (cp & 0x3F))};
        sb_append_mem(sb, b, 3);
    } else {
        char b[4] = {(char)(0xF0 | (cp >> 18)), (char)(0x80 | ((cp >> 12) & 0x3F)),
                     (char)(0x80 | ((cp >> 6) & 0x3F)), (char)(0x80 | (cp & 0x3F))};
        sb_append_mem(sb, b, 4);
    }
}

/* Collapse whitespace to single space and trim; truncate to JS UTF-16 code units `limit` with "…". */
static char *collapse_and_limit_n(const char *text, size_t len, size_t limit, bool trim_ends) {
    StrBuf collapsed;
    sb_init(&collapsed);
    bool in_ws = false;
    bool started = false;
    size_t pos = 0;
    while (pos < len) {
        size_t prev = pos;
        uint32_t cp = utf8_next(text, len, &pos);
        bool is_ws = (cp == ' ' || cp == '\t' || cp == '\n' || cp == '\r' || cp == '\f' || cp == '\v' ||
                      cp == 0x00A0 || cp == 0xFEFF || cp == 0x3000);
        if (is_ws) {
            if (started || !trim_ends) in_ws = true;
        } else {
            if (in_ws) {
                sb_append_char(&collapsed, ' ');
                in_ws = false;
            }
            started = true;
            sb_append_mem(&collapsed, text + prev, pos - prev);
        }
    }
    if (!trim_ends && in_ws) sb_append_char(&collapsed, ' ');

    if (limit == 0 || collapsed.len == 0) {
        return collapsed.data ? collapsed.data : xstrdup("");
    }
    /* Count UTF-16 units and truncate at `limit` */
    size_t units = 0;
    pos = 0;
    size_t cut_byte = collapsed.len;
    bool truncated = false;
    while (pos < collapsed.len) {
        size_t prev = pos;
        uint32_t cp = utf8_next(collapsed.data, collapsed.len, &pos);
        size_t u = (cp >= 0x10000) ? 2 : 1;
        if (units + u > limit) {
            cut_byte = prev;
            truncated = true;
            break;
        }
        units += u;
    }
    if (!truncated) return collapsed.data;
    StrBuf out;
    sb_init(&out);
    sb_append_mem(&out, collapsed.data, cut_byte);
    sb_append_str(&out, "…");
    sb_free(&collapsed);
    return out.data;
}

static char *collapse_and_limit(const char *text, size_t limit, bool trim_ends) {
    return collapse_and_limit_n(text, text ? strlen(text) : 0, limit, trim_ends);
}

static char *ascii_lower_dup(const char *s, size_t len) {
    char *r = (char *)malloc(len + 1);
    if (!r) _exit(1);
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        r[i] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : (char)c;
    }
    r[len] = '\0';
    return r;
}

/* ==================== Minimal JSON Scanner ==================== */

static void skip_ws(const char *s, size_t len, size_t *p) {
    while (*p < len && (s[*p] == ' ' || s[*p] == '\t' || s[*p] == '\n' || s[*p] == '\r')) (*p)++;
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static bool parse_json_string(const char *s, size_t len, size_t *p, StrBuf *out) {
    skip_ws(s, len, p);
    if (*p >= len || s[*p] != '"') return false;
    (*p)++;
    out->len = 0;
    if (out->data) out->data[0] = '\0';
    size_t chunk_start = *p;
    while (*p < len) {
        char c = s[*p];
        if (c == '"') {
            if (*p > chunk_start) sb_append_mem(out, s + chunk_start, *p - chunk_start);
            (*p)++;
            return true;
        }
        if (c == '\\') {
            if (*p > chunk_start) sb_append_mem(out, s + chunk_start, *p - chunk_start);
            (*p)++;
            if (*p >= len) return false;
            char e = s[*p];
            (*p)++;
            if (e == '"' || e == '\\' || e == '/') sb_append_char(out, e);
            else if (e == 'b') sb_append_char(out, '\b');
            else if (e == 'f') sb_append_char(out, '\f');
            else if (e == 'n') sb_append_char(out, '\n');
            else if (e == 'r') sb_append_char(out, '\r');
            else if (e == 't') sb_append_char(out, '\t');
            else if (e == 'u' && *p + 4 <= len) {
                int h0 = hex_val(s[*p]), h1 = hex_val(s[*p + 1]), h2 = hex_val(s[*p + 2]), h3 = hex_val(s[*p + 3]);
                if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return false;
                uint32_t cp = (uint32_t)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
                *p += 4;
                if (cp >= 0xD800 && cp <= 0xDBFF && *p + 6 <= len && s[*p] == '\\' && s[*p + 1] == 'u') {
                    int l0 = hex_val(s[*p + 2]), l1 = hex_val(s[*p + 3]), l2 = hex_val(s[*p + 4]), l3 = hex_val(s[*p + 5]);
                    if (l0 >= 0 && l1 >= 0 && l2 >= 0 && l3 >= 0) {
                        uint32_t low = (uint32_t)((l0 << 12) | (l1 << 8) | (l2 << 4) | l3);
                        if (low >= 0xDC00 && low <= 0xDFFF) {
                            cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                            *p += 6;
                        }
                    }
                }
                sb_append_utf8(out, cp);
            } else {
                sb_append_char(out, e);
            }
            chunk_start = *p;
            continue;
        }
        (*p)++;
    }
    return false;
}

static bool skip_json_value(const char *s, size_t len, size_t *p);

static bool skip_json_value(const char *s, size_t len, size_t *p) {
    skip_ws(s, len, p);
    if (*p >= len) return false;
    char c = s[*p];
    if (c == '"') {
        (*p)++;
        while (*p < len) {
            if (s[*p] == '\\') { (*p) += 2; continue; }
            if (s[*p] == '"') { (*p)++; return true; }
            (*p)++;
        }
        return false;
    }
    if (c == '{') {
        (*p)++;
        skip_ws(s, len, p);
        if (*p < len && s[*p] == '}') { (*p)++; return true; }
        while (*p < len) {
            if (!skip_json_value(s, len, p)) return false;
            skip_ws(s, len, p);
            if (*p >= len || s[*p] != ':') return false;
            (*p)++;
            if (!skip_json_value(s, len, p)) return false;
            skip_ws(s, len, p);
            if (*p < len && s[*p] == ',') { (*p)++; continue; }
            if (*p < len && s[*p] == '}') { (*p)++; return true; }
            return false;
        }
        return false;
    }
    if (c == '[') {
        (*p)++;
        skip_ws(s, len, p);
        if (*p < len && s[*p] == ']') { (*p)++; return true; }
        while (*p < len) {
            if (!skip_json_value(s, len, p)) return false;
            skip_ws(s, len, p);
            if (*p < len && s[*p] == ',') { (*p)++; continue; }
            if (*p < len && s[*p] == ']') { (*p)++; return true; }
            return false;
        }
        return false;
    }
    while (*p < len && s[*p] != ',' && s[*p] != '}' && s[*p] != ']' &&
           s[*p] != ' ' && s[*p] != '\t' && s[*p] != '\n' && s[*p] != '\r') {
        (*p)++;
    }
    return true;
}

static bool parse_json_bool(const char *s, size_t len, size_t *p, bool *out) {
    skip_ws(s, len, p);
    if (*p + 4 <= len && memcmp(s + *p, "true", 4) == 0) { *out = true; *p += 4; return true; }
    if (*p + 5 <= len && memcmp(s + *p, "false", 5) == 0) { *out = false; *p += 5; return true; }
    return false;
}

static bool term_is_json_plain(const char *s, size_t len) {
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x20 || c == '"' || c == '\\') return false;
    }
    return true;
}

/* Scans a JSON string token using SIMD memchr for '"'. */
static bool scan_json_string_raw(const char *s, size_t len, size_t *p,
                                 const char **raw_ptr, size_t *raw_len) {
    skip_ws(s, len, p);
    if (*p >= len || s[*p] != '"') return false;
    size_t start = ++(*p);
    size_t cur = start;
    while (cur < len) {
        const char *q = (const char *)memchr(s + cur, '"', len - cur);
        if (!q) return false;
        size_t qpos = (size_t)(q - s);
        /* Count consecutive backslashes immediately before '"' */
        size_t bs = 0;
        while (qpos > start + bs && s[qpos - 1 - bs] == '\\') bs++;
        if ((bs & 1) == 0) {
            *raw_ptr = s + start;
            *raw_len = qpos - start;
            *p = qpos + 1;
            return true;
        }
        cur = qpos + 1;
    }
    return false;
}
static bool skip_json_string_fast(const char *s, size_t len, size_t *p) {
    skip_ws(s, len, p);
    if (*p >= len || s[*p] != '"') return false;
    (*p)++;
    while (*p < len) {
        if (s[*p] == '\\') { (*p) += 2; continue; }
        if (s[*p] == '"') { (*p)++; return true; }
        (*p)++;
    }
    return false;
}

/* Zero-copy when no escape sequences exist; otherwise decodes into `scratch`. */
static bool parse_json_string_view(const char *s, size_t len, size_t *p, StrBuf *scratch, const char **out_ptr, size_t *out_len) {
    skip_ws(s, len, p);
    if (*p >= len || s[*p] != '"') return false;
    size_t start = ++(*p);
    while (*p < len) {
        char c = s[*p];
        if (c == '"') {
            *out_ptr = s + start;
            *out_len = *p - start;
            (*p)++;
            return true;
        }
        if (c == '\\') {
            *p = start - 1;
            if (!parse_json_string(s, len, p, scratch)) return false;
            *out_ptr = scratch->data ? scratch->data : "";
            *out_len = scratch->len;
            return true;
        }
        (*p)++;
    }
    return false;
}
static bool parse_json_int(const char *s, size_t len, size_t *p, long long *out) {
    skip_ws(s, len, p);
    if (*p >= len) return false;
    char *end = NULL;
    long long v = strtoll(s + *p, &end, 10);
    if (end == s + *p) return false;
    *out = v;
    *p = (size_t)(end - s);
    return true;
}

/* ==================== POSIX Unix Socket RPC Client ==================== */

static int unix_connect(const char *sock_path) {
    if (strlen(sock_path) >= sizeof(((struct sockaddr_un *)0)->sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    struct timeval tv = {.tv_sec = 30, .tv_usec = 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, sock_path, sizeof(addr.sun_path) - 1);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static bool write_all(int fd, const char *buf, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = write(fd, buf + sent, len - sent);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        sent += (size_t)n;
    }
    return true;
}

static bool http_unix_request(const char *sock_path, const char *method, const char *path,
                              const char *body, size_t body_len, int *status_out, StrBuf *resp_body) {
    int fd = unix_connect(sock_path);
    if (fd < 0) return false;
    StrBuf req;
    sb_init(&req);
    char hdr[512];
    if (body) {
        snprintf(hdr, sizeof(hdr),
                 "%s %s HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n"
                 "Content-Length: %zu\r\nConnection: close\r\n\r\n",
                 method, path, body_len);
    } else {
        snprintf(hdr, sizeof(hdr),
                 "%s %s HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
                 method, path);
    }
    sb_append_str(&req, hdr);
    if (body && body_len > 0) sb_append_mem(&req, body, body_len);
    bool ok = write_all(fd, req.data, req.len);
    sb_free(&req);
    if (!ok) { close(fd); return false; }

    StrBuf raw;
    sb_init(&raw);
    char tmp[8192];
    for (;;) {
        ssize_t n = read(fd, tmp, sizeof(tmp));
        if (n < 0) {
            if (errno == EINTR) continue;
            sb_free(&raw);
            close(fd);
            return false;
        }
        if (n == 0) break;
        sb_append_mem(&raw, tmp, (size_t)n);
    }
    close(fd);
    if (raw.len < 12) { sb_free(&raw); return false; }

    int status = 0;
    if (sscanf(raw.data, "HTTP/%*d.%*d %d", &status) != 1) { sb_free(&raw); return false; }
    *status_out = status;

    const char *sep = strstr(raw.data, "\r\n\r\n");
    if (!sep) { sb_free(&raw); return false; }
    size_t hdr_len = (size_t)(sep - raw.data);
    bool chunked = false;
    for (const char *p = raw.data; p < sep; p++) {
        if (strncasecmp(p, "Transfer-Encoding:", 18) == 0 && strncasecmp(p + 18, " chunked", 8) == 0) {
            chunked = true;
            break;
        }
    }
    const char *b = sep + 4;
    size_t blen = raw.len - hdr_len - 4;
    resp_body->len = 0;
    if (!chunked) {
        sb_append_mem(resp_body, b, blen);
    } else {
        size_t pos = 0;
        while (pos < blen) {
            char *end = NULL;
            unsigned long csz = strtoul(b + pos, &end, 16);
            if (!end || end == b + pos) break;
            const char *crlf = strstr(end, "\r\n");
            if (!crlf) break;
            pos = (size_t)(crlf - b) + 2;
            if (csz == 0) break;
            if (pos + csz > blen) csz = blen - pos;
            sb_append_mem(resp_body, b + pos, csz);
            pos += csz;
            if (pos + 2 <= blen && b[pos] == '\r' && b[pos + 1] == '\n') pos += 2;
        }
    }
    sb_free(&raw);
    return true;
}

typedef struct {
    bool valid;
    int exit_code;
    bool recycle;
    StrBuf out;
    StrBuf err;
} RpcResp;

static bool post_rpc(const char *sock_path, const char *req_json, size_t req_len, RpcResp *r) {
    memset(r, 0, sizeof(*r));
    sb_init(&r->out);
    sb_init(&r->err);
    int status = 0;
    StrBuf body;
    sb_init(&body);
    if (!http_unix_request(sock_path, "POST", "/rpc", req_json, req_len, &status, &body) || status != 200) {
        sb_free(&body);
        return false;
    }
    size_t p = 0;
    skip_ws(body.data, body.len, &p);
    if (p >= body.len || body.data[p] != '{') { sb_free(&body); return false; }
    p++;
    StrBuf key;
    sb_init(&key);
    while (p < body.len) {
        skip_ws(body.data, body.len, &p);
        if (p < body.len && body.data[p] == '}') { p++; break; }
        if (!parse_json_string(body.data, body.len, &p, &key)) break;
        skip_ws(body.data, body.len, &p);
        if (p >= body.len || body.data[p] != ':') break;
        p++;
        if (strcmp(key.data, "exitCode") == 0) {
            long long v = 0;
            if (parse_json_int(body.data, body.len, &p, &v)) r->exit_code = (int)v;
        } else if (strcmp(key.data, "stdout") == 0) {
            parse_json_string(body.data, body.len, &p, &r->out);
        } else if (strcmp(key.data, "stderr") == 0) {
            parse_json_string(body.data, body.len, &p, &r->err);
        } else if (strcmp(key.data, "recycle") == 0) {
            parse_json_bool(body.data, body.len, &p, &r->recycle);
        } else {
            skip_json_value(body.data, body.len, &p);
        }
        skip_ws(body.data, body.len, &p);
        if (p < body.len && body.data[p] == ',') p++;
    }
    sb_free(&key);
    sb_free(&body);
    r->valid = true;
    return true;
}

static bool probe_health(const char *sock_path, const char *stamp) {
    int status = 0;
    StrBuf body;
    sb_init(&body);
    bool ok = false;
    if (http_unix_request(sock_path, "GET", "/health", NULL, 0, &status, &body) && status == 200) {
        StrBuf needle;
        sb_init(&needle);
        sb_append_str(&needle, "\"stamp\":");
        sb_append_json_str(&needle, stamp);
        if (body.data && strstr(body.data, needle.data)) ok = true;
        sb_free(&needle);
    }
    sb_free(&body);
    return ok;
}

static int try_acquire_lock(const char *lock_path) {
    int fd = open(lock_path, O_CREAT | O_EXCL | O_WRONLY, 0600);
    if (fd >= 0) return fd;
    if (errno != EEXIST) return -1;
    struct stat st;
    if (stat(lock_path, &st) == 0 && (now_ms() - stat_mtime_ms(&st) > STALE_LOCK_MS)) {
        unlink(lock_path);
        return open(lock_path, O_CREAT | O_EXCL | O_WRONLY, 0600);
    }
    return -1;
}

static void spawn_daemon(const char *core_path, const char *sock_path, const char *stamp) {
    pid_t pid = fork();
    if (pid == 0) {
        setsid();
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            dup2(devnull, 0);
            dup2(devnull, 1);
            dup2(devnull, 2);
            if (devnull > 2) close(devnull);
        }
        setenv("SESSIONS_NO_DAEMON", "1", 1);
        char *args[] = {(char *)core_path, "_daemon", "--socket", (char *)sock_path, "--stamp", (char *)stamp, NULL};
        execv(core_path, args);
        execvp(core_path, args);
        _exit(127);
    }
}

static int run_via_daemon_or_exec(const char *core_path, const char *data_dir, int argc, char **argv) {
    const char *no_daemon = getenv("SESSIONS_NO_DAEMON");
    if (no_daemon && strcmp(no_daemon, "1") == 0) {
        exec_core(core_path, argc, argv);
    }
    char sock_path[PATH_MAX];
    snprintf(sock_path, sizeof(sock_path), "%s/d.sock", data_dir);
    if (strlen(sock_path) > MAX_UNIX_SOCKET_PATH) {
        exec_core(core_path, argc, argv);
    }

    char stamp[128];
    struct stat cst;
    if (stat(core_path, &cst) == 0) {
        long long mtime_ms = (long long)cst.st_mtimespec.tv_sec * 1000LL + (long long)(cst.st_mtimespec.tv_nsec / 1000000L);
        snprintf(stamp, sizeof(stamp), "%s:%lld:%lld", SESSIONS_VERSION, mtime_ms, (long long)cst.st_size);
    } else {
        snprintf(stamp, sizeof(stamp), "%s", SESSIONS_VERSION);
    }

    char cwd[PATH_MAX];
    if (!getcwd(cwd, sizeof(cwd))) snprintf(cwd, sizeof(cwd), "/");
    const char *cc_id = getenv("CLAUDE_CODE_SESSION_ID");
    const char *agy_id = getenv("ANTIGRAVITY_CONVERSATION_ID");

    StrBuf req;
    sb_init(&req);
    sb_append_str(&req, "{\"argv\":[");
    for (int i = 1; i < argc; i++) {
        if (i > 1) sb_append_char(&req, ',');
        sb_append_json_str(&req, argv[i]);
    }
    sb_append_str(&req, "],\"cwd\":");
    sb_append_json_str(&req, cwd);
    sb_append_str(&req, ",\"env\":{");
    bool need_comma = false;
    if (cc_id && cc_id[0]) {
        sb_append_str(&req, "\"CLAUDE_CODE_SESSION_ID\":");
        sb_append_json_str(&req, cc_id);
        need_comma = true;
    }
    if (agy_id && agy_id[0]) {
        if (need_comma) sb_append_char(&req, ',');
        sb_append_str(&req, "\"ANTIGRAVITY_CONVERSATION_ID\":");
        sb_append_json_str(&req, agy_id);
    }
    sb_append_str(&req, "},\"stamp\":");
    sb_append_json_str(&req, stamp);
    sb_append_char(&req, '}');

    RpcResp r;
    if (post_rpc(sock_path, req.data, req.len, &r) && r.valid && !r.recycle) {
        if (r.out.len > 0) fwrite(r.out.data, 1, r.out.len, stdout);
        if (r.err.len > 0) fwrite(r.err.data, 1, r.err.len, stderr);
        int code = r.exit_code;
        sb_free(&r.out); sb_free(&r.err); sb_free(&req);
        return code;
    }
    sb_free(&r.out); sb_free(&r.err);

    char lock_path[PATH_MAX];
    snprintf(lock_path, sizeof(lock_path), "%s/d.lock", data_dir);
    mkdir(data_dir, 0755);
    int lfd = try_acquire_lock(lock_path);
    if (lfd >= 0) {
        if (!probe_health(sock_path, stamp)) {
            unlink(sock_path);
            spawn_daemon(core_path, sock_path, stamp);
            double deadline = now_ms() + START_WAIT_MS;
            while (now_ms() < deadline) {
                if (probe_health(sock_path, stamp)) break;
                usleep(20000);
            }
        }
        close(lfd);
        unlink(lock_path);
        if (post_rpc(sock_path, req.data, req.len, &r) && r.valid && !r.recycle) {
            if (r.out.len > 0) fwrite(r.out.data, 1, r.out.len, stdout);
            if (r.err.len > 0) fwrite(r.err.data, 1, r.err.len, stderr);
            int code = r.exit_code;
            sb_free(&r.out); sb_free(&r.err); sb_free(&req);
            return code;
        }
        sb_free(&r.out); sb_free(&r.err);
    } else {
        double deadline = now_ms() + START_WAIT_MS;
        while (now_ms() < deadline) {
            usleep(30000);
            if (post_rpc(sock_path, req.data, req.len, &r) && r.valid && !r.recycle) {
                if (r.out.len > 0) fwrite(r.out.data, 1, r.out.len, stdout);
                if (r.err.len > 0) fwrite(r.err.data, 1, r.err.len, stderr);
                int code = r.exit_code;
                sb_free(&r.out); sb_free(&r.err); sb_free(&req);
                return code;
            }
            sb_free(&r.out); sb_free(&r.err);
        }
    }
    sb_free(&req);
    exec_core(core_path, argc, argv);
    return 1;
}

/* ==================== Stars (stars.json) ==================== */

typedef struct {
    char *id;
    bool starred;
    char *note;
    char *name;
    bool archived;
    bool pinned;
    char *status;
    char *added;
    size_t orig_idx;
} MarkEntry;

typedef struct {
    MarkEntry *items;
    size_t len;
    size_t cap;
} MarkList;

static void marks_free(MarkList *ml) {
    for (size_t i = 0; i < ml->len; i++) {
        free(ml->items[i].id);
        free(ml->items[i].note);
        free(ml->items[i].name);
        free(ml->items[i].status);
        free(ml->items[i].added);
    }
    free(ml->items);
    ml->items = NULL;
    ml->len = ml->cap = 0;
}

static const MarkEntry *marks_find(const MarkList *ml, const char *id) {
    for (size_t i = 0; i < ml->len; i++) {
        if (strcmp(ml->items[i].id, id) == 0) return &ml->items[i];
    }
    return NULL;
}

static bool is_valid_status(const char *s) {
    return strcmp(s, "") == 0 || strcmp(s, "todo") == 0 || strcmp(s, "in progress") == 0 ||
           strcmp(s, "review") == 0 || strcmp(s, "blocked") == 0 || strcmp(s, "done") == 0 ||
           strcmp(s, "archived") == 0;
}

static void load_marks(const char *marks_path, MarkList *ml) {
    ml->items = NULL;
    ml->len = ml->cap = 0;
    FILE *fp = fopen(marks_path, "rb");
    if (!fp) return;
    fseek(fp, 0, SEEK_END);
    long fsz = ftell(fp);
    if (fsz <= 0 || fsz > 16 * 1024 * 1024) { fclose(fp); return; }
    rewind(fp);
    char *buf = (char *)malloc((size_t)fsz + 1);
    if (!buf) { fclose(fp); return; }
    size_t n = fread(buf, 1, (size_t)fsz, fp);
    fclose(fp);
    buf[n] = '\0';

    size_t p = 0;
    skip_ws(buf, n, &p);
    if (p >= n || buf[p] != '{') { free(buf); return; }
    p++;
    StrBuf id, k, v;
    sb_init(&id); sb_init(&k); sb_init(&v);
    while (p < n) {
        skip_ws(buf, n, &p);
        if (p < n && buf[p] == '}') break;
        if (!parse_json_string(buf, n, &p, &id)) break;
        skip_ws(buf, n, &p);
        if (p >= n || buf[p] != ':') break;
        p++;
        skip_ws(buf, n, &p);
        if (p >= n || buf[p] != '{') {
            skip_json_value(buf, n, &p);
        } else {
            p++;
            MarkEntry e;
            memset(&e, 0, sizeof(e));
            e.id = xstrdup(id.data ? id.data : "");
            bool has_starred = false;
            while (p < n) {
                skip_ws(buf, n, &p);
                if (p < n && buf[p] == '}') { p++; break; }
                if (!parse_json_string(buf, n, &p, &k)) break;
                skip_ws(buf, n, &p);
                if (p >= n || buf[p] != ':') break;
                p++;
                skip_ws(buf, n, &p);
                if (strcmp(k.data, "starred") == 0) {
                    bool b = false;
                    if (parse_json_bool(buf, n, &p, &b)) { e.starred = b; has_starred = true; }
                    else skip_json_value(buf, n, &p);
                } else if (strcmp(k.data, "note") == 0 && p < n && buf[p] == '"') {
                    if (parse_json_string(buf, n, &p, &v)) { free(e.note); e.note = xstrdup(v.data ? v.data : ""); }
                } else if (strcmp(k.data, "name") == 0 && p < n && buf[p] == '"') {
                    if (parse_json_string(buf, n, &p, &v)) { free(e.name); e.name = xstrdup(v.data ? v.data : ""); }
                } else if (strcmp(k.data, "archived") == 0) {
                    bool b = false;
                    if (parse_json_bool(buf, n, &p, &b)) e.archived = b;
                    else skip_json_value(buf, n, &p);
                } else if (strcmp(k.data, "pinned") == 0) {
                    bool b = false;
                    if (parse_json_bool(buf, n, &p, &b)) e.pinned = b;
                    else skip_json_value(buf, n, &p);
                } else if (strcmp(k.data, "status") == 0 && p < n && buf[p] == '"') {
                    if (parse_json_string(buf, n, &p, &v) && is_valid_status(v.data ? v.data : "")) {
                        free(e.status); e.status = xstrdup(v.data ? v.data : "");
                    }
                } else if (strcmp(k.data, "added") == 0 && p < n && buf[p] == '"') {
                    if (parse_json_string(buf, n, &p, &v)) { free(e.added); e.added = xstrdup(v.data ? v.data : ""); }
                } else {
                    skip_json_value(buf, n, &p);
                }
                skip_ws(buf, n, &p);
                if (p < n && buf[p] == ',') p++;
            }
            /* isStarred(mark): mark?.starred ?? Boolean(mark) */
            if (!has_starred) e.starred = true;
            e.orig_idx = ml->len;
            if (ml->len == ml->cap) {
                ml->cap = ml->cap ? ml->cap * 2 : 64;
                ml->items = (MarkEntry *)realloc(ml->items, ml->cap * sizeof(MarkEntry));
            }
            ml->items[ml->len++] = e;
        }
        skip_ws(buf, n, &p);
        if (p < n && buf[p] == ',') p++;
    }
    sb_free(&id); sb_free(&k); sb_free(&v);
    free(buf);
}

/* ==================== SQLite Open & Freshness Check ==================== */

static sqlite3 *open_readonly_db(const char *db_path) {
    sqlite3 *db = NULL;
    if (sqlite3_open_v2(db_path, &db, SQLITE_OPEN_READONLY, NULL) != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return NULL;
    }
    sqlite3_busy_timeout(db, 2000);
    sqlite3_exec(db, "PRAGMA mmap_size = 0; PRAGMA cache_size = -2000; PRAGMA temp_store = FILE;", NULL, NULL, NULL);
    return db;
}

static bool db_get_kv(sqlite3 *db, const char *key, char *out, size_t out_sz) {
    sqlite3_stmt *st = NULL;
    bool ok = false;
    if (sqlite3_prepare_v2(db, "SELECT value FROM meta_kv WHERE key = ?", -1, &st, NULL) == SQLITE_OK) {
        sqlite3_bind_text(st, 1, key, -1, SQLITE_STATIC);
        if (sqlite3_step(st) == SQLITE_ROW) {
            const char *v = (const char *)sqlite3_column_text(st, 0);
            if (v) { snprintf(out, out_sz, "%s", v); ok = true; }
        }
        sqlite3_finalize(st);
    }
    return ok;
}

static bool path_newer_than(const char *path, double ref_ms) {
    struct stat st;
    if (stat(path, &st) != 0) return false;
    return stat_mtime_ms(&st) > ref_ms;
}

enum watch_kind { ROLLOUT_DIRS, ANNOTATION_FILES };

static bool entries_newer_than(const char *path, double ref_ms, enum watch_kind kind) {
    DIR *dir = opendir(path);
    if (!dir) return errno != ENOENT;
    bool dirty = false;
    while (!dirty) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { dirty = errno != 0; break; }
        const char *name = entry->d_name;
        if (kind == ROLLOUT_DIRS) {
            if (entry->d_type != DT_DIR && entry->d_type != DT_UNKNOWN) continue;
            if (!strcmp(name, ".") || !strcmp(name, "..")) continue;
        } else {
            const char *ext = strrchr(name, '.');
            if (!ext || strcmp(ext, ".pbtxt")) continue;
        }
        struct stat st;
        if (fstatat(dirfd(dir), name, &st, AT_SYMLINK_NOFOLLOW) != 0) { dirty = true; break; }
        if (kind == ANNOTATION_FILES) {
            dirty = stat_mtime_ms(&st) > ref_ms;
        } else if (S_ISDIR(st.st_mode)) {
            char child[PATH_MAX];
            dirty = stat_mtime_ms(&st) > ref_ms ||
                    snprintf(child, sizeof(child), "%s/%s", path, name) >= (int)sizeof(child) ||
                    entries_newer_than(child, ref_ms, kind);
        }
    }
    closedir(dir);
    return dirty;
}

static bool is_index_fresh(sqlite3 *db, const char *home, const char *data_dir) {
    char val[64];
    if (!db_get_kv(db, "schema_version", val, sizeof(val)) || strcmp(val, INDEX_SCHEMA_VERSION) != 0) return false;
    if (!db_get_kv(db, "code_version", val, sizeof(val)) || strcmp(val, INDEX_CODE_VERSION) != 0) return false;
    if (!db_get_kv(db, "archive_indexed", val, sizeof(val)) || strcmp(val, "1") != 0) return false;
    if (!db_get_kv(db, "live_roots_version", val, sizeof(val)) || strcmp(val, LIVE_ROOTS_VERSION) != 0) return false;

    char marker[PATH_MAX];
    snprintf(marker, sizeof(marker), "%s/.live-sync-ok", data_dir);
    struct stat mst;
    if (stat(marker, &mst) != 0) return false;
    double sync_ms = stat_mtime_ms(&mst);

    /* Always verify stars.json and sources.json have not changed since last sync */
    char stars_path[PATH_MAX];
    snprintf(stars_path, sizeof(stars_path), "%s/stars.json", data_dir);
    if (path_newer_than(stars_path, sync_ms)) return false;

    const char *env_sources = getenv("AGENT_SESSIONS_SOURCES_FILE");
    char sources_path[PATH_MAX];
    if (env_sources && env_sources[0]) snprintf(sources_path, sizeof(sources_path), "%s", env_sources);
    else snprintf(sources_path, sizeof(sources_path), "%s/sources.json", data_dir);
    if (path_newer_than(sources_path, sync_ms)) return false;

    /* Within 1000ms sync cooldown, match daemon syncCooldownMs=1000 */
    if (now_ms() - sync_ms < SYNC_COOLDOWN_MS) return true;

    /* Check live root directories & upstream metadata files */
    char p[PATH_MAX];
    const char *rel_paths[] = {
        ".claude/projects",
        ".codex/sessions",
        ".codex/archived_sessions",
        ".codex/session_index.jsonl",
        ".codex/state_5.sqlite",
        ".codex/state_5.sqlite-wal",
        ".pi/agent/sessions",
        ".gemini/antigravity-cli/conversations",
        ".gemini/antigravity-cli/brain",
        ".gemini/antigravity-cli/annotations",
        ".gemini/antigravity-cli/conversation_summaries.db",
        ".gemini/antigravity-cli/conversation_summaries.db-wal",
        ".gemini/antigravity/conversations",
        ".gemini/antigravity/brain",
        ".gemini/antigravity/annotations",
        ".gemini/antigravity/conversation_summaries.db",
        ".gemini/antigravity/conversation_summaries.db-wal",
    };
    for (size_t i = 0; i < sizeof(rel_paths) / sizeof(rel_paths[0]); i++) {
        snprintf(p, sizeof(p), "%s/%s", home, rel_paths[i]);
        if (path_newer_than(p, sync_ms)) return false;
        if (!strcmp(rel_paths[i], ".codex/archived_sessions") && entries_newer_than(p, sync_ms, ROLLOUT_DIRS)) return false;
        if ((!strcmp(rel_paths[i], ".gemini/antigravity/annotations") ||
             !strcmp(rel_paths[i], ".gemini/antigravity-cli/annotations")) &&
            entries_newer_than(p, sync_ms, ANNOTATION_FILES)) return false;
    }

    /* Check local ChatGPT Work mirror directory (never stat codex.db-wal here to keep fast path hot) */
    snprintf(p, sizeof(p), "%s/chatgpt-mirror", data_dir);
    if (path_newer_than(p, sync_ms)) return false;

    /* Quick stat check on indexed live files to detect in-place edits or deletions */
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db, "SELECT path, signature FROM files WHERE scope = 'live' AND role != 'skip'", -1, &st, NULL) != SQLITE_OK) {
        return false;
    }
    bool clean = true;
    while (sqlite3_step(st) == SQLITE_ROW) {
        const char *fpath = (const char *)sqlite3_column_text(st, 0);
        const char *sig = (const char *)sqlite3_column_text(st, 1);
        if (!fpath || !sig) continue;
        struct stat fst;
        if (stat(fpath, &fst) != 0) { clean = false; break; }
        /* signature format: "<ctimeMs>:<mtimeMs>:<size>" */
        const char *last_colon = strrchr(sig, ':');
        if (!last_colon || strtoll(last_colon + 1, NULL, 10) != (long long)fst.st_size) {
            clean = false;
            break;
        }
        if (stat_mtime_ms(&fst) > sync_ms || stat_ctime_ms(&fst) > sync_ms || access(fpath, R_OK) != 0) { clean = false; break; }
    }
    sqlite3_finalize(st);
    return clean;
}

/* ==================== Command: stars ==================== */

static int cmp_marks_desc(const void *a, const void *b) {
    const MarkEntry *ma = *(const MarkEntry *const *)a;
    const MarkEntry *mb = *(const MarkEntry *const *)b;
    const char *aa = ma->added ? ma->added : "";
    const char *ab = mb->added ? mb->added : "";
    int c = strcmp(ab, aa);
    if (c != 0) return c;
    return (ma->orig_idx < mb->orig_idx) ? -1 : (ma->orig_idx > mb->orig_idx ? 1 : 0);
}

static int cmd_stars(const char *data_dir) {
    char path[PATH_MAX];
    snprintf(path, sizeof(path), "%s/stars.json", data_dir);
    MarkList ml;
    load_marks(path, &ml);
    MarkEntry **starred = (MarkEntry **)malloc((ml.len + 1) * sizeof(MarkEntry *));
    size_t count = 0;
    for (size_t i = 0; i < ml.len; i++) {
        if (ml.items[i].starred) starred[count++] = &ml.items[i];
    }
    if (count == 0) {
        printf("还没有标记任何 session（sessions star <id前缀> [备注]）\n");
    } else {
        qsort(starred, count, sizeof(MarkEntry *), cmp_marks_desc);
        for (size_t i = 0; i < count; i++) {
            printf("★ %s  [%s]  %s\n", starred[i]->id,
                   starred[i]->added ? starred[i]->added : "",
                   starred[i]->note ? starred[i]->note : "");
        }
    }
    free(starred);
    marks_free(&ml);
    return 0;
}

/* ==================== Command: index --status ==================== */

static int cmd_index_status(sqlite3 *db, const char *db_path, bool json) {
    long long db_bytes = 0, wal_bytes = 0;
    struct stat st;
    if (stat(db_path, &st) == 0) db_bytes = (long long)st.st_size;
    char wal_path[PATH_MAX];
    snprintf(wal_path, sizeof(wal_path), "%s-wal", db_path);
    if (stat(wal_path, &st) == 0) wal_bytes = (long long)st.st_size;

    long long live_sessions = 0, archive_sessions = 0;
    sqlite3_stmt *q = NULL;
    if (sqlite3_prepare_v2(db, "SELECT source_kind, COUNT(*) FROM sessions GROUP BY source_kind", -1, &q, NULL) == SQLITE_OK) {
        while (sqlite3_step(q) == SQLITE_ROW) {
            const char *k = (const char *)sqlite3_column_text(q, 0);
            long long c = sqlite3_column_int64(q, 1);
            if (k && strcmp(k, "live") == 0) live_sessions = c;
            else if (k && strcmp(k, "archive") == 0) archive_sessions = c;
        }
        sqlite3_finalize(q);
    }

    long long indexed_files = 0, unreadable_files = 0, evicted_files = 0, dir_unreadable = 0;
    if (sqlite3_prepare_v2(db,
        "SELECT SUM(CASE WHEN role != 'skip' THEN 1 ELSE 0 END), "
        "SUM(CASE WHEN unreadable = 1 THEN 1 ELSE 0 END), "
        "SUM(CASE WHEN tool_out_evicted = 1 THEN 1 ELSE 0 END) FROM files", -1, &q, NULL) == SQLITE_OK) {
        if (sqlite3_step(q) == SQLITE_ROW) {
            indexed_files = sqlite3_column_int64(q, 0);
            unreadable_files = sqlite3_column_int64(q, 1);
            evicted_files = sqlite3_column_int64(q, 2);
        }
        sqlite3_finalize(q);
    }
    if (sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM unreadable_dirs", -1, &q, NULL) == SQLITE_OK) {
        if (sqlite3_step(q) == SQLITE_ROW) dir_unreadable = sqlite3_column_int64(q, 0);
        sqlite3_finalize(q);
    }
    unreadable_files += dir_unreadable;

    long long cap = 0;
    char cap_str[64];
    if (db_get_kv(db, "tool_out_token_cap", cap_str, sizeof(cap_str))) {
        long long v = strtoll(cap_str, NULL, 10);
        if (v > 0) cap = v;
    }

    if (json) {
        StrBuf out;
        sb_init(&out);
        char num[512];
        sb_append_str(&out, "{\n  \"db_path\": ");
        sb_append_json_str(&out, db_path);
        snprintf(num, sizeof(num),
                 ",\n  \"size_bytes\": %lld,\n  \"wal_bytes\": %lld,\n  \"budget_bytes\": %lld,\n"
                 "  \"live_sessions\": %lld,\n  \"archive_sessions\": %lld,\n"
                 "  \"indexed_files\": %lld,\n  \"unreadable_files\": %lld,\n"
                 "  \"evicted_tool_out_files\": %lld,\n  \"tool_out_token_cap\": %lld\n}\n",
                 db_bytes, wal_bytes, BUDGET_BYTES, live_sessions, archive_sessions,
                 indexed_files, unreadable_files, evicted_files, cap);
        sb_append_str(&out, num);
        fwrite(out.data, 1, out.len, stdout);
        sb_free(&out);
    } else {
        double total_mb = (double)(db_bytes + wal_bytes) / (1024.0 * 1024.0);
        double budget_mb = (double)BUDGET_BYTES / (1024.0 * 1024.0);
        double db_mb = (double)db_bytes / (1024.0 * 1024.0);
        double wal_mb = (double)wal_bytes / (1024.0 * 1024.0);
        printf("路径: %s\n", db_path);
        printf("体积: %.1f MB / %.1f MB（DB %.1f MB + WAL %.1f MB）\n", total_mb, budget_mb, db_mb, wal_mb);
        printf("会话: live %lld + archive %lld，索引文件 %lld（不可读 %lld，裁剪工具输出 %lld）\n",
               live_sessions, archive_sessions, indexed_files, unreadable_files, evicted_files);
    }
    return 0;
}

/* ==================== Native Find Engine ==================== */

typedef struct {
    char *raw;
    char *lower;
    size_t lower_len;
    char *fts_query;
    bool needs_literal;
} CompiledTerm;

static bool compile_term(const char *raw_in, CompiledTerm *out) {
    memset(out, 0, sizeof(*out));
    const char *s = raw_in;
    while (*s && isspace((unsigned char)*s)) s++;
    size_t len = strlen(s);
    while (len > 0 && isspace((unsigned char)s[len - 1])) len--;
    out->raw = xstrndup(s, len);
    out->lower = ascii_lower_dup(out->raw, len);
    out->lower_len = len;
    if (len == 0) return true;

    /* Scan runs of CJK [0x4E00..0x9FFF] and ASCII [A-Za-z0-9] */
    char **tokens = NULL;
    size_t tok_len = 0, tok_cap = 0;
    size_t pos = 0;
    bool pure_alnum = true;

    while (pos < len) {
        size_t start_pos = pos;
        uint32_t cp = utf8_next(out->raw, len, &pos);
        if (cp >= 0x4E00 && cp <= 0x9FFF) {
            pure_alnum = false;
            uint32_t run[256];
            size_t rlen = 0;
            run[rlen++] = cp;
            while (pos < len) {
                size_t save = pos;
                uint32_t ncp = utf8_next(out->raw, len, &pos);
                if (ncp >= 0x4E00 && ncp <= 0x9FFF) {
                    if (rlen < 256) run[rlen++] = ncp;
                } else {
                    pos = save;
                    break;
                }
            }
            if (rlen == 1) {
                out->needs_literal = true;
                goto done_toks;
            }
            for (size_t i = 0; i + 1 < rlen; i++) {
                StrBuf bg;
                sb_init(&bg);
                sb_append_utf8(&bg, run[i]);
                sb_append_utf8(&bg, run[i + 1]);
                bool dup = false;
                for (size_t j = 0; j < tok_len; j++) if (strcmp(tokens[j], bg.data) == 0) { dup = true; break; }
                if (!dup) {
                    if (tok_len == tok_cap) { tok_cap = tok_cap ? tok_cap * 2 : 8; tokens = (char **)realloc(tokens, tok_cap * sizeof(char *)); }
                    tokens[tok_len++] = bg.data;
                } else {
                    sb_free(&bg);
                }
            }
        } else if ((cp >= 'A' && cp <= 'Z') || (cp >= 'a' && cp <= 'z') || (cp >= '0' && cp <= '9')) {
            size_t rstart = start_pos;
            while (pos < len) {
                unsigned char c = (unsigned char)out->raw[pos];
                if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) pos++;
                else break;
            }
            size_t rlen = pos - rstart;
            if (rlen > MAX_TOKEN_LEN) {
                out->needs_literal = true;
                goto done_toks;
            }
            char *tok = ascii_lower_dup(out->raw + rstart, rlen);
            bool dup = false;
            for (size_t j = 0; j < tok_len; j++) if (strcmp(tokens[j], tok) == 0) { dup = true; break; }
            if (!dup) {
                if (tok_len == tok_cap) { tok_cap = tok_cap ? tok_cap * 2 : 8; tokens = (char **)realloc(tokens, tok_cap * sizeof(char *)); }
                tokens[tok_len++] = tok;
            } else {
                free(tok);
            }
        } else {
            pure_alnum = false;
        }
    }

    if (tok_len == 0) {
        out->needs_literal = true;
    } else if (tok_len == 1 && pure_alnum && strlen(tokens[0]) >= 3) {
        StrBuf q;
        sb_init(&q);
        sb_append_char(&q, '"');
        sb_append_str(&q, tokens[0]);
        sb_append_str(&q, "\"*");
        out->fts_query = q.data;
    } else {
        StrBuf q;
        sb_init(&q);
        for (size_t i = 0; i < tok_len; i++) {
            if (i > 0) sb_append_str(&q, " AND ");
            sb_append_char(&q, '"');
            sb_append_str(&q, tokens[i]);
            sb_append_char(&q, '"');
        }
        out->fts_query = q.data;
    }

done_toks:
    for (size_t i = 0; i < tok_len; i++) free(tokens[i]);
    free(tokens);
    return true;
}

static bool parse_epoch_opt(const char *raw, bool is_until, double *out) {
    size_t len = strlen(raw);
    if (len >= 2) {
        char u = raw[len - 1];
        if (u == 'm' || u == 'h' || u == 'd' || u == 'w') {
            bool all_digits = true;
            for (size_t i = 0; i + 1 < len; i++) if (!isdigit((unsigned char)raw[i])) { all_digits = false; break; }
            if (all_digits) {
                long long n = strtoll(raw, NULL, 10);
                double mult = (u == 'm') ? 60.0 : (u == 'h') ? 3600.0 : (u == 'd') ? 86400.0 : 604800.0;
                *out = now_ms() / 1000.0 - (double)n * mult;
                return true;
            }
        }
    }
    int y = 0, mo = 0, d = 0;
    if (len == 10 && raw[4] == '-' && raw[7] == '-' && sscanf(raw, "%4d-%2d-%2d", &y, &mo, &d) == 3) {
        struct tm tm_v;
        memset(&tm_v, 0, sizeof(tm_v));
        tm_v.tm_year = y - 1900;
        tm_v.tm_mon = mo - 1;
        tm_v.tm_mday = d + (is_until ? 1 : 0);
        tm_v.tm_isdst = -1;
        time_t t = mktime(&tm_v);
        if (t == (time_t)-1) return false;
        *out = is_until ? ((double)t - 0.001) : (double)t;
        return true;
    }
    return false;
}

typedef struct {
    int64_t rowid;
    char *id;
    char *tool;
    char *client;
    char *source_kind;
    char *source_id;
    char *source_label;
    char *source_scope;
    char *root_id;
    char *session_id;
    char *source_path;
    char *original_id;
    char *cwd;
    char *name;
    char *first_msg;
    double birth;
    double mtime;
    long long size_kb;
    char *model;
    char *thinking_level;
    char *history_base;
    char *primary_action_json;
    /* Hydrated mark fields */
    char *display_name;
    bool starred;
    char *star_note;
    bool archived;
    bool pinned;
    char *status;
} SessionRow;

typedef struct {
    int64_t file_id;
    char *path;
    char *owner_id;
    char *role;
    char *thread;
    char *label;
    char *tool;
    char *signature;
    double mtime;
    char *cwd;
    bool unreadable;
    bool tool_out_evicted;
    bool is_orphan;
    int owner_idx;
} FileRow;

typedef struct {
    int terms_seen;
    double meta_score;
    double main_score;
    double max_child;
    int child_count;
    int best_tier;
    int *matched_files;
    size_t mf_len;
    size_t mf_cap;
    int last_term_seen;
} OwnerAccum;

/* Simple open-addressing int64 -> int hash table */
typedef struct {
    int64_t *keys;
    int *vals;
    size_t cap;
} I64Map;

static void i64map_init(I64Map *m, size_t hint) {
    size_t cap = 64;
    while (cap < hint * 2) cap *= 2;
    m->keys = (int64_t *)malloc(cap * sizeof(int64_t));
    m->vals = (int *)malloc(cap * sizeof(int));
    m->cap = cap;
    for (size_t i = 0; i < cap; i++) m->vals[i] = -1;
}

static void i64map_free(I64Map *m) { free(m->keys); free(m->vals); m->keys = NULL; m->vals = NULL; m->cap = 0; }

static size_t hash_i64(int64_t k) {
    uint64_t x = (uint64_t)k;
    x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ULL;
    x = (x ^ (x >> 27)) * 0x94d049bb133111ebULL;
    return (size_t)(x ^ (x >> 31));
}

static void i64map_put(I64Map *m, int64_t k, int v) {
    size_t mask = m->cap - 1;
    size_t idx = hash_i64(k) & mask;
    while (m->vals[idx] != -1 && m->keys[idx] != k) idx = (idx + 1) & mask;
    m->keys[idx] = k;
    m->vals[idx] = v;
}

static int i64map_get(const I64Map *m, int64_t k) {
    if (m->cap == 0) return -1;
    size_t mask = m->cap - 1;
    size_t idx = hash_i64(k) & mask;
    while (m->vals[idx] != -1) {
        if (m->keys[idx] == k) return m->vals[idx];
        idx = (idx + 1) & mask;
    }
    return -1;
}

/* Simple string -> int hash table */
typedef struct {
    const char **keys;
    int *vals;
    size_t cap;
} StrMap;

static void strmap_init(StrMap *m, size_t hint) {
    size_t cap = 64;
    while (cap < hint * 2) cap *= 2;
    m->keys = (const char **)calloc(cap, sizeof(const char *));
    m->vals = (int *)malloc(cap * sizeof(int));
    m->cap = cap;
    for (size_t i = 0; i < cap; i++) m->vals[i] = -1;
}

static void strmap_free(StrMap *m) { free(m->keys); free(m->vals); m->keys = NULL; m->vals = NULL; m->cap = 0; }

static size_t hash_str(const char *s) {
    uint64_t h = 14695981039346656037ULL;
    while (*s) { h ^= (unsigned char)*s++; h *= 1099511628211ULL; }
    return (size_t)h;
}

static void strmap_put(StrMap *m, const char *k, int v) {
    size_t mask = m->cap - 1;
    size_t idx = hash_str(k) & mask;
    while (m->keys[idx] && strcmp(m->keys[idx], k) != 0) idx = (idx + 1) & mask;
    m->keys[idx] = k;
    m->vals[idx] = v;
}

static int strmap_get(const StrMap *m, const char *k) {
    if (!k || m->cap == 0) return -1;
    size_t mask = m->cap - 1;
    size_t idx = hash_str(k) & mask;
    while (m->keys[idx]) {
        if (strcmp(m->keys[idx], k) == 0) return m->vals[idx];
        idx = (idx + 1) & mask;
    }
    return -1;
}

/* ==================== Tally, Snippet, Hit Ranking (src/search.ts exact port) ==================== */

typedef enum {
    KIND_USER = 0,
    KIND_ASSISTANT = 1,
    KIND_THINKING = 2,
    KIND_TOOL_CALL = 3,
    KIND_TOOL_OUTPUT = 4,
    KIND_META = 5
} HitKind;

static const char *KIND_NAMES[6] = {"user", "assistant", "thinking", "tool_call", "tool_output", "meta"};
static const char *KIND_SHORT[6] = {"u", "a", "th", "call", "out", "meta"};

typedef struct {
    HitKind kind;
    char *field;   /* meta only */
    char *thread;  /* event only */
    int ordinal;
    char *tool;
    char *snippet;
    int term_count;
} RankedHit;

typedef struct {
    int counts[5];
    int hits;
    uint64_t seen_mask;
    RankedHit best[3];
    int best_len;
} Tally;

static void ranked_hit_free(RankedHit *h) {
    free(h->field); free(h->thread); free(h->tool); free(h->snippet);
    memset(h, 0, sizeof(*h));
}

static void tally_free(Tally *t) {
    for (int i = 0; i < t->best_len; i++) ranked_hit_free(&t->best[i]);
    t->best_len = 0;
}

/* Case-insensitive substring search (SIMD NEON / memchr accelerated, UTF-8 byte-safe) */
static const char *find_icase_first(const char *hay, size_t hlen, const char *needle_lower, size_t nlen) {
    if (nlen == 0) return hay;
    if (nlen > hlen) return NULL;
    unsigned char first = (unsigned char)needle_lower[0];
    unsigned char first_up = (first >= 'a' && first <= 'z') ? (unsigned char)(first - 32) : first;
    size_t limit = hlen - nlen;

    if (first == first_up) {
        size_t i = 0;
        while (i <= limit) {
            const char *m = (const char *)memchr(hay + i, first, limit - i + 1);
            if (!m) return NULL;
            i = (size_t)(m - hay);
            bool match = true;
            for (size_t j = 1; j < nlen; j++) {
                unsigned char hc = (unsigned char)hay[i + j];
                if (hc >= 'A' && hc <= 'Z') hc += 32;
                if (hc != (unsigned char)needle_lower[j]) { match = false; break; }
            }
            if (match) return hay + i;
            i++;
        }
        return NULL;
    }

    size_t i = 0;
#ifdef __aarch64__
    uint8x16_t vlow = vdupq_n_u8(first);
    uint8x16_t vmask = vdupq_n_u8(0x20);
    unsigned char last = (unsigned char)needle_lower[nlen - 1];
    bool last_alpha = (last >= 'a' && last <= 'z');
    uint8x16_t vlast = vdupq_n_u8(last);
    while (i + 16 <= limit + 1) {
        uint8x16_t c0 = vld1q_u8((const uint8_t *)(hay + i));
        uint8x16_t eq = vceqq_u8(vorrq_u8(c0, vmask), vlow);
        if (nlen > 1) {
            uint8x16_t c1 = vld1q_u8((const uint8_t *)(hay + i + nlen - 1));
            uint8x16_t eq1 = vceqq_u8(last_alpha ? vorrq_u8(c1, vmask) : c1, vlast);
            eq = vandq_u8(eq, eq1);
        }
        if (vmaxvq_u8(eq) != 0) {
            for (size_t k = 0; k < 16 && i + k <= limit; k++) {
                unsigned char c = (unsigned char)hay[i + k];
                if (c != first && c != first_up) continue;
                bool match = true;
                for (size_t j = 1; j < nlen; j++) {
                    unsigned char hc = (unsigned char)hay[i + k + j];
                    if (hc >= 'A' && hc <= 'Z') hc += 32;
                    if (hc != (unsigned char)needle_lower[j]) { match = false; break; }
                }
                if (match) return hay + i + k;
            }
        }
        i += 16;
    }
#endif
    for (; i <= limit; i++) {
        unsigned char c = (unsigned char)hay[i];
        if (c != first && c != first_up) continue;
        bool match = true;
        for (size_t j = 1; j < nlen; j++) {
            unsigned char hc = (unsigned char)hay[i + j];
            if (hc >= 'A' && hc <= 'Z') hc += 32;
            if (hc != (unsigned char)needle_lower[j]) { match = false; break; }
        }
        if (match) return hay + i;
    }
    return NULL;
}

static const char *find_icase_last(const char *hay, size_t hlen, const char *needle_lower, size_t nlen) {
    if (nlen == 0) return hay + hlen;
    if (nlen > hlen) return NULL;
    unsigned char first = (unsigned char)needle_lower[0];
    unsigned char first_up = (first >= 'a' && first <= 'z') ? (unsigned char)(first - 32) : first;
    for (size_t i = hlen - nlen + 1; i > 0; i--) {
        size_t pos = i - 1;
        unsigned char c = (unsigned char)hay[pos];
        if (c != first && c != first_up) continue;
        bool match = true;
        for (size_t j = 1; j < nlen; j++) {
            unsigned char hc = (unsigned char)hay[pos + j];
            if (hc >= 'A' && hc <= 'Z') hc += 32;
            if (hc != (unsigned char)needle_lower[j]) { match = false; break; }
        }
        if (match) return hay + pos;
    }
    return NULL;
}

/* Convert byte offset to JS UTF-16 unit index and slice by UTF-16 units */
static size_t utf16_len(const char *s, size_t blen) {
    size_t u = 0, pos = 0;
    while (pos < blen) {
        uint32_t cp = utf8_next(s, blen, &pos);
        u += (cp >= 0x10000) ? 2 : 1;
    }
    return u;
}

static size_t byte_offset_for_utf16(const char *s, size_t blen, size_t target_u) {
    size_t u = 0, pos = 0;
    while (pos < blen && u < target_u) {
        uint32_t cp = utf8_next(s, blen, &pos);
        u += (cp >= 0x10000) ? 2 : 1;
    }
    return pos;
}

static char *make_snippet_n(const char *value, size_t raw_len, const CompiledTerm *terms, size_t nterms, HitKind kind) {
    const char *src = value ? value : "";
    size_t src_len = value ? raw_len : 0;
    bool prefix_clipped = false, suffix_clipped = false;

    /* For huge single events (>8KB), slice an 8KB window around the hit before whitespace folding */
    if (src_len > 8192) {
        const char *hit_ptr = NULL;
        for (size_t i = 0; i < nterms; i++) {
            const char *m = (kind == KIND_TOOL_OUTPUT)
                ? find_icase_last(src, src_len, terms[i].lower, terms[i].lower_len)
                : find_icase_first(src, src_len, terms[i].lower, terms[i].lower_len);
            if (!m) continue;
            if (!hit_ptr || (kind == KIND_TOOL_OUTPUT ? m > hit_ptr : m < hit_ptr)) hit_ptr = m;
        }
        size_t center = hit_ptr ? (size_t)(hit_ptr - src) : 0;
        size_t wstart = center > 2048 ? center - 2048 : 0;
        while (wstart > 0 && wstart < src_len && (((unsigned char)src[wstart] & 0xC0) == 0x80)) wstart++;
        size_t wend = center + 4096;
        if (wend > src_len) wend = src_len;
        while (wend < src_len && (((unsigned char)src[wend] & 0xC0) == 0x80)) wend++;
        prefix_clipped = (wstart > 0);
        suffix_clipped = (wend < src_len);
        src = src + wstart;
        src_len = wend - wstart;
    }

    char *text = collapse_and_limit_n(src, src_len, 0, true);
    size_t tlen = strlen(text);
    bool found = false;
    size_t best_u = 0, best_ulen = 0;
    for (size_t i = 0; i < nterms; i++) {
        const char *m = (kind == KIND_TOOL_OUTPUT)
            ? find_icase_last(text, tlen, terms[i].lower, terms[i].lower_len)
            : find_icase_first(text, tlen, terms[i].lower, terms[i].lower_len);
        if (!m) continue;
        size_t u = utf16_len(text, (size_t)(m - text));
        size_t ul = utf16_len(terms[i].lower, terms[i].lower_len);
        if (!found || (kind == KIND_TOOL_OUTPUT ? u > best_u : u < best_u)) {
            found = true;
            best_u = u;
            best_ulen = ul;
        }
    }
    size_t total_u = utf16_len(text, tlen);
    if (!found) {
        if (total_u > 100 || suffix_clipped) {
            size_t b = total_u > 100 ? byte_offset_for_utf16(text, tlen, 100) : tlen;
            StrBuf sb; sb_init(&sb);
            sb_append_mem(&sb, text, b);
            sb_append_str(&sb, "…");
            free(text);
            return sb.data;
        }
        return text;
    }
    size_t start_u = best_u > 40 ? best_u - 40 : 0;
    size_t end_u = best_u + best_ulen + 60;
    if (end_u > total_u) end_u = total_u;
    size_t sb_off = byte_offset_for_utf16(text, tlen, start_u);
    size_t eb_off = byte_offset_for_utf16(text, tlen, end_u);
    StrBuf out;
    sb_init(&out);
    if (start_u > 0 || prefix_clipped) sb_append_str(&out, "…");
    sb_append_mem(&out, text + sb_off, eb_off - sb_off);
    if (end_u < total_u || suffix_clipped) sb_append_str(&out, "…");
    free(text);
    return out.data;
}

static char *make_snippet(const char *value, const CompiledTerm *terms, size_t nterms, HitKind kind) {
    return make_snippet_n(value, value ? strlen(value) : 0, terms, nterms, kind);
}

static bool is_tier1_meta_field(const char *f) {
    return strcmp(f, "name") == 0 || strcmp(f, "star_note") == 0 || strcmp(f, "first_msg") == 0;
}

static int cmp_ranked_hit(const RankedHit *a, const RankedHit *b) {
    if (a->term_count != b->term_count) return b->term_count - a->term_count;
    int ra = (a->kind == KIND_META) ? (is_tier1_meta_field(a->field) ? 0 : 6) : ((int)a->kind + 1);
    int rb = (b->kind == KIND_META) ? (is_tier1_meta_field(b->field) ? 0 : 6) : ((int)b->kind + 1);
    if (ra != rb) return ra - rb;
    int ta = (a->kind == KIND_META) ? 0 : (strcmp(a->thread, "main") == 0 ? 0 : 1);
    int tb = (b->kind == KIND_META) ? 0 : (strcmp(b->thread, "main") == 0 ? 0 : 1);
    if (ta != tb) return ta - tb;
    int oa = (a->kind == KIND_META) ? 0 : a->ordinal;
    int ob = (b->kind == KIND_META) ? 0 : b->ordinal;
    return oa - ob;
}

static void insert_best_hit(RankedHit *best, int *best_len, RankedHit cand) {
    int pos = *best_len;
    for (int i = 0; i < *best_len; i++) {
        if (cmp_ranked_hit(&cand, &best[i]) < 0) { pos = i; break; }
    }
    if (pos >= 3) {
        ranked_hit_free(&cand);
        return;
    }
    if (*best_len == 3) {
        ranked_hit_free(&best[2]);
    } else {
        (*best_len)++;
    }
    for (int i = *best_len - 1; i > pos; i--) best[i] = best[i - 1];
    best[pos] = cand;
}

static int hit_kind_rank(HitKind kind, const char *field) {
    if (kind == KIND_META) return is_tier1_meta_field(field) ? 0 : 6;
    return (int)kind + 1;
}

static bool would_enter_best(const RankedHit *best, int best_len, int term_count, HitKind kind, const char *thread, int ordinal) {
    if (best_len < 3) return true;
    const RankedHit *worst = &best[2];
    if (term_count != worst->term_count) return term_count > worst->term_count;
    int ra = hit_kind_rank(kind, NULL);
    int rb = hit_kind_rank(worst->kind, worst->field);
    if (ra != rb) return ra < rb;
    int ta = (strcmp(thread, "main") == 0) ? 0 : 1;
    int tb = (worst->kind == KIND_META) ? 0 : (strcmp(worst->thread, "main") == 0 ? 0 : 1);
    if (ta != tb) return ta < tb;
    int ob = (worst->kind == KIND_META) ? 0 : worst->ordinal;
    return ordinal < ob;
}

static void feed_tally_event(Tally *t, HitKind kind, bool injected, const char *tool,
                             const char *text, size_t text_len, int ordinal,
                             const CompiledTerm *terms, size_t nterms, const char *thread) {
    uint64_t mask = 0;
    int mcount = 0;
    for (size_t i = 0; i < nterms; i++) {
        if (find_icase_first(text, text_len, terms[i].lower, terms[i].lower_len)) {
            mask |= (1ULL << i);
            mcount++;
        }
    }
    if (mcount == 0) return;
    if (injected) return;
    t->seen_mask |= mask;
    t->counts[(int)kind]++;
    t->hits++;
    if (!would_enter_best(t->best, t->best_len, mcount, kind, thread, ordinal)) return;
    RankedHit cand;
    memset(&cand, 0, sizeof(cand));
    cand.kind = kind;
    cand.thread = xstrdup(thread);
    cand.ordinal = ordinal;
    cand.tool = (tool && tool[0]) ? xstrdup(tool) : NULL;
    cand.snippet = make_snippet_n(text, text_len, terms, nterms, kind);
    cand.term_count = mcount;
    insert_best_hit(t->best, &t->best_len, cand);
}

static double g_prof_sql_ms = 0, g_prof_zstd_ms = 0, g_prof_scan_ms = 0;
static size_t g_prof_zstd_bytes = 0, g_prof_files = 0;

typedef struct {
    HitKind kind;
    int ordinal;
    int term_count;
    size_t text_tok_pos;
    const char *tool_ptr;
    size_t tool_len;
} PendingBest;

static bool pending_better(const PendingBest *a, const PendingBest *b) {
    if (a->term_count != b->term_count) return a->term_count > b->term_count;
    if (a->kind != b->kind) return (int)a->kind < (int)b->kind;
    return a->ordinal < b->ordinal;
}

static void insert_pending_best(PendingBest *arr, int *len, PendingBest cand) {
    int pos = *len;
    for (int i = 0; i < *len; i++) {
        if (pending_better(&cand, &arr[i])) { pos = i; break; }
    }
    if (pos >= 3) return;
    if (*len < 3) (*len)++;
    for (int i = *len - 1; i > pos; i--) arr[i] = arr[i - 1];
    arr[pos] = cand;
}

/* Stream cached zstd events from file_events_cache; returns false on cache miss or decompression failure. */
static bool tally_from_cache(sqlite3 *db, int64_t file_id, const char *signature,
                             const CompiledTerm *terms, size_t nterms, const char *thread, Tally *out) {
    memset(out, 0, sizeof(*out));
    double t0 = now_ms();
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(db, "SELECT events_zst FROM file_events_cache WHERE file_id = ? AND signature = ?", -1, &st, NULL) != SQLITE_OK) {
        return false;
    }
    sqlite3_bind_int64(st, 1, file_id);
    sqlite3_bind_text(st, 2, signature, -1, SQLITE_STATIC);
    bool ok = false;
    if (sqlite3_step(st) == SQLITE_ROW) {
        double t1 = now_ms();
        g_prof_sql_ms += (t1 - t0);
        const void *blob = sqlite3_column_blob(st, 0);
        int blen = sqlite3_column_bytes(st, 0);
        if (blob && blen > 0) {
            unsigned long long dsize = ZSTD_getFrameContentSize(blob, (size_t)blen);
            if (dsize != ZSTD_CONTENTSIZE_ERROR && dsize != ZSTD_CONTENTSIZE_UNKNOWN && dsize <= 32ULL * 1024ULL * 1024ULL) {
                char *json = (char *)malloc((size_t)dsize + 1);
                if (json) {
                    size_t res = ZSTD_decompress(json, (size_t)dsize, blob, (size_t)blen);
                    double t2 = now_ms();
                    g_prof_zstd_ms += (t2 - t1);
                    g_prof_zstd_bytes += res;
                    g_prof_files++;
                    if (!ZSTD_isError(res)) {
                        json[res] = '\0';
                        /* Parse JSON array of [kind, injected, tool, timestamp, text] */
                        size_t p = 0;
                        skip_ws(json, res, &p);
                        if (p < res && json[p] == '[') {
                            p++;
                            StrBuf s_kind, s_tool, s_text;
                            sb_init(&s_kind); sb_init(&s_tool); sb_init(&s_text);
                            bool all_terms_plain = true;
                            for (size_t ti = 0; ti < nterms; ti++) {
                                if (!term_is_json_plain(terms[ti].raw, terms[ti].lower_len)) { all_terms_plain = false; break; }
                            }
                            PendingBest pending[3];
                            int pending_len = 0;
                            int ordinal = 0;
                            ok = true;
                            while (p < res) {
                                skip_ws(json, res, &p);
                                if (p < res && json[p] == ']') break;
                                if (p >= res || json[p] != '[') { ok = false; break; }
                                p++;
                                long long inj = 0;
                                const char *kp = NULL, *tp = NULL;
                                size_t klen = 0, tlen = 0;
                                if (!parse_json_string_view(json, res, &p, &s_kind, &kp, &klen)) { ok = false; break; }
                                skip_ws(json, res, &p); if (p < res && json[p] == ',') p++;
                                if (!parse_json_int(json, res, &p, &inj)) { ok = false; break; }
                                skip_ws(json, res, &p); if (p < res && json[p] == ',') p++;
                                if (!parse_json_string_view(json, res, &p, &s_tool, &tp, &tlen)) { ok = false; break; }
                                skip_ws(json, res, &p); if (p < res && json[p] == ',') p++;
                                if (!skip_json_string_fast(json, res, &p)) { ok = false; break; }
                                skip_ws(json, res, &p); if (p < res && json[p] == ',') p++;

                                size_t text_tok_pos = p;
                                const char *raw_tx = NULL;
                                size_t raw_txlen = 0;
                                if (!scan_json_string_raw(json, res, &p, &raw_tx, &raw_txlen)) { ok = false; break; }
                                skip_ws(json, res, &p);
                                if (p < res && json[p] == ']') p++;
                                skip_ws(json, res, &p);
                                if (p < res && json[p] == ',') p++;

                                int cur_ord = ordinal++;
                                if (inj != 0) continue;

                                HitKind hk = KIND_USER;
                                if (klen == 4 && memcmp(kp, "user", 4) == 0) hk = KIND_USER;
                                else if (klen == 9 && memcmp(kp, "assistant", 9) == 0) hk = KIND_ASSISTANT;
                                else if (klen == 8 && memcmp(kp, "thinking", 8) == 0) hk = KIND_THINKING;
                                else if (klen == 9 && memcmp(kp, "tool_call", 9) == 0) hk = KIND_TOOL_CALL;
                                else if (klen == 11 && memcmp(kp, "tool_output", 11) == 0) hk = KIND_TOOL_OUTPUT;

                                if (all_terms_plain) {
                                    uint64_t mask = 0;
                                    int mcount = 0;
                                    bool need_exact = false;
                                    for (size_t ti = 0; ti < nterms; ti++) {
                                        const char *m = find_icase_first(raw_tx, raw_txlen, terms[ti].lower, terms[ti].lower_len);
                                        if (m) {
                                            if (m > raw_tx && m[-1] == '\\') { need_exact = true; break; }
                                            mask |= (1ULL << ti);
                                            mcount++;
                                        }
                                    }
                                    if (!need_exact) {
                                        if (mcount == 0) continue;
                                        out->seen_mask |= mask;
                                        out->counts[(int)hk]++;
                                        out->hits++;
                                        PendingBest pb = {hk, cur_ord, mcount, text_tok_pos, tp, tlen};
                                        insert_pending_best(pending, &pending_len, pb);
                                        continue;
                                    }
                                }
                                {
                                    size_t dp = text_tok_pos;
                                    const char *txp = NULL;
                                    size_t txlen = 0;
                                    if (!parse_json_string_view(json, res, &dp, &s_text, &txp, &txlen)) { ok = false; break; }
                                    char tool_tmp[128];
                                    if (tlen > 0) {
                                        size_t cp = tlen < sizeof(tool_tmp) - 1 ? tlen : sizeof(tool_tmp) - 1;
                                        memcpy(tool_tmp, tp, cp);
                                        tool_tmp[cp] = '\0';
                                    } else {
                                        tool_tmp[0] = '\0';
                                    }
                                    feed_tally_event(out, hk, false, tool_tmp, txp, txlen,
                                                     cur_ord, terms, nterms, thread);
                                }
                            }
                            /* Materialize snippets ONLY for the final top-3 winners of this file */
                            for (int bi = 0; bi < pending_len; bi++) {
                                size_t dp = pending[bi].text_tok_pos;
                                const char *txp = NULL;
                                size_t txlen = 0;
                                if (!parse_json_string_view(json, res, &dp, &s_text, &txp, &txlen)) continue;
                                RankedHit cand;
                                memset(&cand, 0, sizeof(cand));
                                cand.kind = pending[bi].kind;
                                cand.thread = xstrdup(thread);
                                cand.ordinal = pending[bi].ordinal;
                                cand.tool = pending[bi].tool_len > 0 ? xstrndup(pending[bi].tool_ptr, pending[bi].tool_len) : NULL;
                                cand.snippet = make_snippet_n(txp, txlen, terms, nterms, pending[bi].kind);
                                cand.term_count = pending[bi].term_count;
                                insert_best_hit(out->best, &out->best_len, cand);
                            }
                            sb_free(&s_kind); sb_free(&s_tool); sb_free(&s_text);
                        }
                        g_prof_scan_ms += (now_ms() - t2);
                    }
                    free(json);
                }
            }
        }
    }
    sqlite3_finalize(st);
    if (!ok) tally_free(out);
    return ok;
}

/* ==================== Output Formatting ==================== */

static void format_stamp(double epoch, char *buf, size_t sz) {
    time_t t = (time_t)epoch;
    struct tm lt;
    localtime_r(&t, &lt);
    snprintf(buf, sz, "%02d-%02d %02d:%02d", lt.tm_mon + 1, lt.tm_mday, lt.tm_hour, lt.tm_min);
}

static void format_tool_label(const SessionRow *s, char *buf, size_t sz) {
    if (strcmp(s->tool, "agy") == 0 && s->client && s->client[0]) {
        snprintf(buf, sz, "agy %s", s->client);
    } else {
        snprintf(buf, sz, "%s", s->tool);
    }
}

static void format_tilde(const char *path, const char *home, char *buf, size_t sz) {
    size_t hlen = strlen(home);
    if (strcmp(path, home) == 0) snprintf(buf, sz, "~");
    else if (strncmp(path, home, hlen) == 0 && path[hlen] == '/') snprintf(buf, sz, "~%s", path + hlen);
    else snprintf(buf, sz, "%s", path);
}

static void sb_append_posix_quoted(StrBuf *sb, const char *val) {
    if (!val || !val[0]) { sb_append_str(sb, "''"); return; }
    bool safe = true;
    for (const unsigned char *p = (const unsigned char *)val; *p; p++) {
        unsigned char c = *p;
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
              c == '_' || c == '@' || c == '%' || c == '+' || c == '=' || c == ':' || c == ',' || c == '.' || c == '/' || c == '-')) {
            safe = false; break;
        }
    }
    if (safe) { sb_append_str(sb, val); return; }
    sb_append_char(sb, '\'');
    for (const char *p = val; *p; p++) {
        if (*p == '\'') sb_append_str(sb, "'\"'\"'");
        else sb_append_char(sb, *p);
    }
    sb_append_char(sb, '\'');
}

static char *format_resume_cmd(const SessionRow *s) {
    StrBuf sb;
    sb_init(&sb);
    const char *id = (s->session_id && s->session_id[0]) ? s->session_id : s->id;
    if (strcmp(s->tool, "chatgpt") == 0) {
        sb_append_str(&sb, "https://chatgpt.com/c/");
        sb_append_str(&sb, id);
        return sb.data;
    }
    sb_append_str(&sb, "cd -- ");
    sb_append_posix_quoted(&sb, s->cwd);
    sb_append_str(&sb, " && ");
    if (strcmp(s->tool, "codex") == 0) {
        sb_append_str(&sb, "codex resume ");
        sb_append_posix_quoted(&sb, id);
        if (s->model && s->model[0]) { sb_append_str(&sb, " -m "); sb_append_posix_quoted(&sb, s->model); }
        if (s->thinking_level && s->thinking_level[0]) {
            StrBuf cfg; sb_init(&cfg);
            sb_append_str(&cfg, "model_reasoning_effort=");
            sb_append_json_str(&cfg, s->thinking_level);
            sb_append_str(&sb, " -c ");
            sb_append_posix_quoted(&sb, cfg.data);
            sb_free(&cfg);
        }
    } else if (strcmp(s->tool, "pi") == 0) {
        sb_append_str(&sb, "pi --session ");
        sb_append_posix_quoted(&sb, id);
        if (s->model && s->model[0]) { sb_append_str(&sb, " --model "); sb_append_posix_quoted(&sb, s->model); }
    } else if (strcmp(s->tool, "agy") == 0) {
        sb_append_str(&sb, "agy -r ");
        sb_append_posix_quoted(&sb, id);
        if (s->model && s->model[0]) { sb_append_str(&sb, " --model "); sb_append_posix_quoted(&sb, s->model); }
    } else {
        sb_append_str(&sb, "claude -r ");
        sb_append_posix_quoted(&sb, id);
        if (s->model && s->model[0]) { sb_append_str(&sb, " --model "); sb_append_posix_quoted(&sb, s->model); }
        if (s->thinking_level && s->thinking_level[0]) { sb_append_str(&sb, " --effort "); sb_append_posix_quoted(&sb, s->thinking_level); }
    }
    return sb.data;
}

typedef struct {
    int owner_idx;
    double score;
    int tier;
} RankedOwner;

static const SessionRow *g_sort_sessions = NULL;
static bool g_sort_by_time = false;

static int cmp_ranked_owner(const void *a, const void *b) {
    const RankedOwner *oa = (const RankedOwner *)a;
    const RankedOwner *ob = (const RankedOwner *)b;
    const SessionRow *sa = &g_sort_sessions[oa->owner_idx];
    const SessionRow *sb = &g_sort_sessions[ob->owner_idx];
    if (g_sort_by_time) {
        if (oa->tier != ob->tier) return oa->tier - ob->tier;
    } else {
        if (oa->score != ob->score) return (ob->score > oa->score) ? 1 : -1;
    }
    if (sa->mtime != sb->mtime) return (sb->mtime > sa->mtime) ? 1 : -1;
    return strcmp(sa->id, sb->id);
}

static const FileRow *g_sort_files = NULL;
static int cmp_child_mtime_desc(const void *a, const void *b) {
    int ia = *(const int *)a;
    int ib = *(const int *)b;
    double ma = g_sort_files[ia].mtime;
    double mb = g_sort_files[ib].mtime;
    if (ma != mb) return (mb > ma) ? 1 : -1;
    return 0;
}

typedef struct {
    char *thread;
    char *label;
    int hits;
} VerifiedThread;

typedef struct {
    int owner_idx;
    int tier;
    int counts[6];
    VerifiedThread *threads;
    size_t threads_len;
    RankedHit best[3];
    int best_len;
} VerifiedResult;

/* Returns: 0 on native success, -1 to fallback to sessions-core */
static int try_native_find(sqlite3 *db, const char *home, const char *data_dir, int argc, char **argv) {
    /* Parse args matching src/cli.ts */
    bool json = false, self_flag = false;
    bool has_since = false, has_until = false;
    double since_val = 0, until_val = 0;
    const char *cwd_opt = NULL;
    const char *tools_opt = NULL;
    const char *sort_opt = NULL;
    int limit = 20;

    const char *raw_terms[64];
    size_t raw_nterms = 0;

    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        if (strcmp(a, "-v") == 0 || strcmp(a, "--verbose") == 0) return -1;
        if (strcmp(a, "--json") == 0) { json = true; continue; }
        if (strcmp(a, "--self") == 0) { self_flag = true; continue; }
        if (strcmp(a, "-n") == 0) {
            if (i + 1 >= argc) return -1;
            char *end = NULL;
            long v = strtol(argv[++i], &end, 10);
            if (!end || *end != '\0' || v < 1 || v > 100000) return -1;
            limit = (int)v;
            continue;
        }
        if (strcmp(a, "--since") == 0) {
            if (i + 1 >= argc || !parse_epoch_opt(argv[++i], false, &since_val)) return -1;
            has_since = true; continue;
        }
        if (strcmp(a, "--until") == 0) {
            if (i + 1 >= argc || !parse_epoch_opt(argv[++i], true, &until_val)) return -1;
            has_until = true; continue;
        }
        if (strcmp(a, "--cwd") == 0) {
            if (i + 1 >= argc) return -1;
            cwd_opt = argv[++i]; continue;
        }
        if (strcmp(a, "--tool") == 0) {
            if (i + 1 >= argc) return -1;
            tools_opt = argv[++i]; continue;
        }
        if (strcmp(a, "--sort") == 0) {
            if (i + 1 >= argc) return -1;
            sort_opt = argv[++i];
            if (strcmp(sort_opt, "relevance") != 0 && strcmp(sort_opt, "time") != 0) return -1;
            continue;
        }
        if (i == 1 && strcmp(a, "find") == 0) continue;
        if (raw_nterms == 0 && strcmp(a, "find") == 0) continue;
        if (raw_nterms >= 64) return -1;
        raw_terms[raw_nterms++] = a;
    }
    if (raw_nterms == 0) return -1;

    /* Tool filter mask */
    bool allow_claude = true, allow_codex = true, allow_pi = true, allow_agy = true, allow_chatgpt = true;
    if (tools_opt) {
        allow_claude = allow_codex = allow_pi = allow_agy = allow_chatgpt = false;
        char *copy = xstrdup(tools_opt);
        char *tok = strtok(copy, ",");
        while (tok) {
            if (strcmp(tok, "claude") == 0) allow_claude = true;
            else if (strcmp(tok, "codex") == 0) allow_codex = true;
            else if (strcmp(tok, "pi") == 0) allow_pi = true;
            else if (strcmp(tok, "agy") == 0) allow_agy = true;
            else if (strcmp(tok, "chatgpt") == 0) allow_chatgpt = true;
            else { free(copy); return -1; }
            tok = strtok(NULL, ",");
        }
        free(copy);
    }

    /* Resolve cwd option */
    char cwd_abs[PATH_MAX] = "";
    char cwd_prefix[PATH_MAX] = "";
    if (cwd_opt) {
        char cur[PATH_MAX];
        if (cwd_opt[0] == '/') snprintf(cwd_abs, sizeof(cwd_abs), "%s", cwd_opt);
        else if (getcwd(cur, sizeof(cur))) snprintf(cwd_abs, sizeof(cwd_abs), "%s/%s", cur, cwd_opt);
        else return -1;
        char real[PATH_MAX];
        if (realpath(cwd_abs, real)) snprintf(cwd_abs, sizeof(cwd_abs), "%s", real);
        else {
            /* Normalize trailing slash if path doesn't exist */
            size_t cl = strlen(cwd_abs);
            while (cl > 1 && cwd_abs[cl - 1] == '/') cwd_abs[--cl] = '\0';
        }
        size_t cl = strlen(cwd_abs);
        if (cl > 0 && cwd_abs[cl - 1] == '/') snprintf(cwd_prefix, sizeof(cwd_prefix), "%s", cwd_abs);
        else snprintf(cwd_prefix, sizeof(cwd_prefix), "%s/", cwd_abs);
    }

    /* Caller exclusion */
    const char *caller = getenv("CLAUDE_CODE_SESSION_ID");
    if (!caller || !caller[0]) caller = getenv("ANTIGRAVITY_CONVERSATION_ID");
    if (self_flag) caller = NULL;

    /* Compile & dedup terms */
    CompiledTerm terms[64];
    size_t nterms = 0;
    for (size_t i = 0; i < raw_nterms; i++) {
        CompiledTerm ct;
        compile_term(raw_terms[i], &ct);
        if (ct.lower_len == 0) { free(ct.raw); free(ct.lower); free(ct.fts_query); continue; }
        bool dup = false;
        for (size_t j = 0; j < nterms; j++) if (strcmp(terms[j].lower, ct.lower) == 0) { dup = true; break; }
        if (dup) { free(ct.raw); free(ct.lower); free(ct.fts_query); continue; }
        if (ct.needs_literal || !ct.fts_query) {
            free(ct.raw); free(ct.lower); free(ct.fts_query);
            for (size_t j = 0; j < nterms; j++) { free(terms[j].raw); free(terms[j].lower); free(terms[j].fts_query); }
            return -1;
        }
        terms[nterms++] = ct;
    }
    if (nterms == 0) return -1;

    bool prof = getenv("SESSIONS_PROFILE") != NULL;
    double tp0 = prof ? now_ms() : 0;
    /* Load stars.json */
    char marks_path[PATH_MAX];
    snprintf(marks_path, sizeof(marks_path), "%s/stars.json", data_dir);
    MarkList marks;
    load_marks(marks_path, &marks);

    /* 1. Load eligible sessions from SQLite (pushed-down since/until filter) */
    SessionRow *sessions = NULL;
    size_t sess_len = 0, sess_cap = 0;
    {
        StrBuf sql;
        sb_init(&sql);
        sb_append_str(&sql, "SELECT session_rowid, id, tool, client, source_kind, source_id, source_label, source_scope, "
                            "root_id, session_id, source_path, original_id, cwd, name, first_msg, birth, mtime, size_kb, "
                            "model, thinking_level, history_base, primary_action_json FROM sessions WHERE 1=1");
        if (has_since) sb_append_str(&sql, " AND mtime >= ?1");
        if (has_until) sb_append_str(&sql, " AND birth <= ?2");
        sqlite3_stmt *st = NULL;
        if (sqlite3_prepare_v2(db, sql.data, -1, &st, NULL) != SQLITE_OK) { sb_free(&sql); goto fail_cleanup; }
        if (has_since) sqlite3_bind_double(st, 1, since_val);
        if (has_until) sqlite3_bind_double(st, 2, until_val);
        while (sqlite3_step(st) == SQLITE_ROW) {
            const char *id = (const char *)sqlite3_column_text(st, 1);
            const char *tool = (const char *)sqlite3_column_text(st, 2);
            const char *cwd = (const char *)sqlite3_column_text(st, 12);
            if (!id || !tool || !cwd) continue;
            if ((strcmp(tool, "claude") == 0 && !allow_claude) || (strcmp(tool, "codex") == 0 && !allow_codex) ||
                (strcmp(tool, "pi") == 0 && !allow_pi) || (strcmp(tool, "agy") == 0 && !allow_agy) ||
                (strcmp(tool, "chatgpt") == 0 && !allow_chatgpt)) continue;
            if (cwd_opt && strcmp(cwd, cwd_abs) != 0 && strncmp(cwd, cwd_prefix, strlen(cwd_prefix)) != 0) continue;
            if (caller && strcmp(id, caller) == 0) continue;

            if (sess_len == sess_cap) {
                sess_cap = sess_cap ? sess_cap * 2 : 256;
                sessions = (SessionRow *)realloc(sessions, sess_cap * sizeof(SessionRow));
            }
            SessionRow *s = &sessions[sess_len++];
            memset(s, 0, sizeof(*s));
            s->rowid = sqlite3_column_int64(st, 0);
            s->id = xstrdup(id);
            s->tool = xstrdup(tool);
            s->client = sqlite3_column_text(st, 3) ? xstrdup((const char *)sqlite3_column_text(st, 3)) : NULL;
            s->source_kind = xstrdup((const char *)sqlite3_column_text(st, 4));
            s->source_id = sqlite3_column_text(st, 5) ? xstrdup((const char *)sqlite3_column_text(st, 5)) : NULL;
            s->source_label = sqlite3_column_text(st, 6) ? xstrdup((const char *)sqlite3_column_text(st, 6)) : NULL;
            s->source_scope = sqlite3_column_text(st, 7) ? xstrdup((const char *)sqlite3_column_text(st, 7)) : NULL;
            s->root_id = xstrdup((const char *)sqlite3_column_text(st, 8));
            s->session_id = sqlite3_column_text(st, 9) ? xstrdup((const char *)sqlite3_column_text(st, 9)) : NULL;
            s->source_path = xstrdup((const char *)sqlite3_column_text(st, 10));
            s->original_id = xstrdup((const char *)sqlite3_column_text(st, 11));
            s->cwd = xstrdup(cwd);
            s->name = xstrdup((const char *)sqlite3_column_text(st, 13));
            s->first_msg = xstrdup((const char *)sqlite3_column_text(st, 14));
            s->birth = sqlite3_column_double(st, 15);
            s->mtime = sqlite3_column_double(st, 16);
            s->size_kb = sqlite3_column_int64(st, 17);
            s->model = xstrdup((const char *)sqlite3_column_text(st, 18));
            s->thinking_level = sqlite3_column_text(st, 19) ? xstrdup((const char *)sqlite3_column_text(st, 19)) : NULL;
            s->history_base = sqlite3_column_text(st, 20) ? xstrdup((const char *)sqlite3_column_text(st, 20)) : NULL;
            s->primary_action_json = sqlite3_column_text(st, 21) ? xstrdup((const char *)sqlite3_column_text(st, 21)) : NULL;

            const MarkEntry *m = marks_find(&marks, s->id);
            const char *raw_name = (strcmp(s->tool, "codex") == 0 || strcmp(s->tool, "agy") == 0 || strcmp(s->tool, "chatgpt") == 0)
                ? (s->name[0] ? s->name : (m && m->name ? m->name : ""))
                : (m && m->name && m->name[0] ? m->name : s->name);
            s->display_name = collapse_and_limit(raw_name, 120, false);
            s->starred = m ? m->starred : false;
            s->star_note = xstrdup(m && m->note ? m->note : "");
            s->archived = m ? m->archived : false;
            s->pinned = m ? m->pinned : false;
            s->status = xstrdup(m && m->status ? m->status : "");
        }
        sqlite3_finalize(st);
        sb_free(&sql);
    }

    I64Map sess_by_rowid;
    StrMap sess_by_id;
    i64map_init(&sess_by_rowid, sess_len + 16);
    strmap_init(&sess_by_id, sess_len + 16);
    for (size_t i = 0; i < sess_len; i++) {
        i64map_put(&sess_by_rowid, sessions[i].rowid, (int)i);
        strmap_put(&sess_by_id, sessions[i].id, (int)i);
    }

    /* Load session_history edges for eligible sessions */
    typedef struct { char *seg_path; int owner_idx; } HistEdge;
    HistEdge *hist_edges = NULL;
    size_t hist_len = 0, hist_cap = 0;
    {
        sqlite3_stmt *st = NULL;
        if (sqlite3_prepare_v2(db, "SELECT owner_id, segment_path FROM session_history", -1, &st, NULL) == SQLITE_OK) {
            while (sqlite3_step(st) == SQLITE_ROW) {
                const char *oid = (const char *)sqlite3_column_text(st, 0);
                const char *sp = (const char *)sqlite3_column_text(st, 1);
                int oidx = oid ? strmap_get(&sess_by_id, oid) : -1;
                if (oidx >= 0 && sp) {
                    if (hist_len == hist_cap) {
                        hist_cap = hist_cap ? hist_cap * 2 : 32;
                        hist_edges = (HistEdge *)realloc(hist_edges, hist_cap * sizeof(HistEdge));
                    }
                    hist_edges[hist_len].seg_path = xstrdup(sp);
                    hist_edges[hist_len].owner_idx = oidx;
                    hist_len++;
                }
            }
            sqlite3_finalize(st);
        }
    }
    StrMap hist_by_path;
    strmap_init(&hist_by_path, hist_len + 16);
    for (size_t i = 0; i < hist_len; i++) strmap_put(&hist_by_path, hist_edges[i].seg_path, (int)i);

    /* 2. Load scoped files */
    FileRow *files = NULL;
    size_t files_len = 0, files_cap = 0;
    char **unreadable_paths = NULL;
    size_t unreadable_len = 0, unreadable_cap = 0;
    int evicted_count = 0;
    {
        sqlite3_stmt *st = NULL;
        if (sqlite3_prepare_v2(db,
            "SELECT file_id, path, owner_id, role, thread, label, tool, signature, mtime, cwd, unreadable, tool_out_evicted "
            "FROM files WHERE role != 'skip'", -1, &st, NULL) == SQLITE_OK) {
            while (sqlite3_step(st) == SQLITE_ROW) {
                const char *tool = (const char *)sqlite3_column_text(st, 6);
                if (!tool) continue;
                if ((strcmp(tool, "claude") == 0 && !allow_claude) || (strcmp(tool, "codex") == 0 && !allow_codex) ||
                    (strcmp(tool, "pi") == 0 && !allow_pi) || (strcmp(tool, "agy") == 0 && !allow_agy) ||
                    (strcmp(tool, "chatgpt") == 0 && !allow_chatgpt)) continue;
                const char *fpath = (const char *)sqlite3_column_text(st, 1);
                const char *oid = (const char *)sqlite3_column_text(st, 2);
                double fmtime = sqlite3_column_double(st, 8);
                const char *fcwd = (const char *)sqlite3_column_text(st, 9);
                if (!fcwd) fcwd = "";
                bool unread = sqlite3_column_int(st, 10) != 0;
                bool evicted = sqlite3_column_int(st, 11) != 0;

                int oidx = (oid && oid[0]) ? strmap_get(&sess_by_id, oid) : -1;
                bool owned = oidx >= 0;
                bool history_owned = hist_len > 0 && strmap_get(&hist_by_path, fpath) >= 0;
                bool in_range = (!has_since || fmtime >= since_val) && (!has_until || fmtime <= until_val);
                bool under_cwd = !cwd_opt || strcmp(fcwd, cwd_abs) == 0 || strncmp(fcwd, cwd_prefix, strlen(cwd_prefix)) == 0;
                bool elig_orphan = (!oid || !oid[0]) && in_range && under_cwd;

                if (unread) {
                    if (owned || history_owned || (!oid || !oid[0])) {
                        bool dup = false;
                        for (size_t k = 0; k < unreadable_len; k++) if (strcmp(unreadable_paths[k], fpath) == 0) { dup = true; break; }
                        if (!dup) {
                            if (unreadable_len == unreadable_cap) { unreadable_cap = unreadable_cap ? unreadable_cap * 2 : 16; unreadable_paths = (char **)realloc(unreadable_paths, unreadable_cap * sizeof(char *)); }
                            unreadable_paths[unreadable_len++] = xstrdup(fpath);
                        }
                    }
                    continue;
                }
                if (!owned && !history_owned && !elig_orphan) continue;
                if (files_len == files_cap) {
                    files_cap = files_cap ? files_cap * 2 : 512;
                    files = (FileRow *)realloc(files, files_cap * sizeof(FileRow));
                }
                FileRow *f = &files[files_len++];
                f->file_id = sqlite3_column_int64(st, 0);
                f->path = xstrdup(fpath);
                f->owner_id = oid ? xstrdup(oid) : NULL;
                f->role = xstrdup((const char *)sqlite3_column_text(st, 3));
                f->thread = xstrdup((const char *)sqlite3_column_text(st, 4));
                f->label = xstrdup((const char *)sqlite3_column_text(st, 5));
                f->tool = xstrdup(tool);
                f->signature = xstrdup((const char *)sqlite3_column_text(st, 7));
                f->mtime = fmtime;
                f->cwd = xstrdup(fcwd);
                f->unreadable = false;
                f->tool_out_evicted = evicted;
                f->is_orphan = elig_orphan;
                f->owner_idx = oidx;
                if (evicted) evicted_count++;
            }
            sqlite3_finalize(st);
        }
        if (sqlite3_prepare_v2(db, "SELECT path, tool FROM unreadable_dirs", -1, &st, NULL) == SQLITE_OK) {
            while (sqlite3_step(st) == SQLITE_ROW) {
                const char *dpath = (const char *)sqlite3_column_text(st, 0);
                const char *tool = (const char *)sqlite3_column_text(st, 1);
                if (!dpath || !tool) continue;
                if ((strcmp(tool, "claude") == 0 && !allow_claude) || (strcmp(tool, "codex") == 0 && !allow_codex) ||
                    (strcmp(tool, "pi") == 0 && !allow_pi) || (strcmp(tool, "agy") == 0 && !allow_agy) ||
                    (strcmp(tool, "chatgpt") == 0 && !allow_chatgpt)) continue;
                bool dup = false;
                for (size_t k = 0; k < unreadable_len; k++) if (strcmp(unreadable_paths[k], dpath) == 0) { dup = true; break; }
                if (!dup) {
                    if (unreadable_len == unreadable_cap) { unreadable_cap = unreadable_cap ? unreadable_cap * 2 : 16; unreadable_paths = (char **)realloc(unreadable_paths, unreadable_cap * sizeof(char *)); }
                    unreadable_paths[unreadable_len++] = xstrdup(dpath);
                }
            }
            sqlite3_finalize(st);
        }
    }

    size_t indexed_files_count = files_len + unreadable_len;

    I64Map file_by_id;
    i64map_init(&file_by_id, files_len + 16);
    for (size_t i = 0; i < files_len; i++) i64map_put(&file_by_id, files[i].file_id, (int)i);

    double tp1 = prof ? now_ms() : 0;
    /* 3. Per-term FTS5 queries (exact match to src/searchIndex.ts) */
    OwnerAccum *accums = (OwnerAccum *)calloc(sess_len + 1, sizeof(OwnerAccum));
    for (size_t i = 0; i < sess_len; i++) { accums[i].best_tier = 3; accums[i].last_term_seen = -1; }
    uint8_t *file_matched_global = (uint8_t *)calloc(files_len + 1, 1);
    int *orphan_terms_seen = (int *)calloc(files_len + 1, sizeof(int));
    int *orphan_last_term = (int *)malloc((files_len + 1) * sizeof(int));
    for (size_t i = 0; i <= files_len; i++) orphan_last_term[i] = -1;

    sqlite3_stmt *q_meta = NULL, *q_meta_t1 = NULL, *q_dlg = NULL, *q_dlg_t1 = NULL, *q_dlg_t2 = NULL, *q_out = NULL;
    sqlite3_prepare_v2(db, "SELECT rowid, -bm25(fts_meta, 12.0, 2.0) FROM fts_meta WHERE fts_meta MATCH ?", -1, &q_meta, NULL);
    sqlite3_prepare_v2(db, "SELECT rowid FROM fts_meta WHERE fts_meta MATCH ?", -1, &q_meta_t1, NULL);
    sqlite3_prepare_v2(db, "SELECT rowid, -bm25(fts_dialog, 6.0, 2.5, 1.0, 0.8) FROM fts_dialog WHERE fts_dialog MATCH ?", -1, &q_dlg, NULL);
    sqlite3_prepare_v2(db, "SELECT rowid FROM fts_dialog WHERE fts_dialog MATCH ?", -1, &q_dlg_t1, NULL);
    sqlite3_prepare_v2(db, "SELECT rowid FROM fts_dialog WHERE fts_dialog MATCH ?", -1, &q_dlg_t2, NULL);
    sqlite3_prepare_v2(db, "SELECT rowid FROM fts_tool_out WHERE fts_tool_out MATCH ?", -1, &q_out, NULL);

    uint8_t *meta_t1 = (uint8_t *)calloc(sess_len + 1, 1);
    uint8_t *dlg_tier = (uint8_t *)calloc(files_len + 1, 1);

    for (size_t ti = 0; ti < nterms; ti++) {
        memset(meta_t1, 0, sess_len + 1);
        memset(dlg_tier, 0, files_len + 1);
        const char *fq = terms[ti].fts_query;

        StrBuf colq;
        sb_init(&colq);
        sb_append_str(&colq, "meta_tier1 : ("); sb_append_str(&colq, fq); sb_append_char(&colq, ')');
        sqlite3_reset(q_meta_t1);
        sqlite3_bind_text(q_meta_t1, 1, colq.data, -1, SQLITE_TRANSIENT);
        while (sqlite3_step(q_meta_t1) == SQLITE_ROW) {
            int idx = i64map_get(&sess_by_rowid, sqlite3_column_int64(q_meta_t1, 0));
            if (idx >= 0) meta_t1[idx] = 1;
        }
        sb_free(&colq);

        sqlite3_reset(q_meta);
        sqlite3_bind_text(q_meta, 1, fq, -1, SQLITE_STATIC);
        while (sqlite3_step(q_meta) == SQLITE_ROW) {
            int idx = i64map_get(&sess_by_rowid, sqlite3_column_int64(q_meta, 0));
            if (idx < 0) continue;
            double sc = sqlite3_column_double(q_meta, 1);
            if (sc < 0) sc = 0;
            accums[idx].meta_score += sc;
            if (meta_t1[idx]) accums[idx].best_tier = 1;
            if (accums[idx].last_term_seen != (int)ti) {
                accums[idx].last_term_seen = (int)ti;
                accums[idx].terms_seen++;
            }
        }

        sb_init(&colq);
        sb_append_str(&colq, "user_t : ("); sb_append_str(&colq, fq); sb_append_char(&colq, ')');
        sqlite3_reset(q_dlg_t1);
        sqlite3_bind_text(q_dlg_t1, 1, colq.data, -1, SQLITE_TRANSIENT);
        while (sqlite3_step(q_dlg_t1) == SQLITE_ROW) {
            int fidx = i64map_get(&file_by_id, sqlite3_column_int64(q_dlg_t1, 0));
            if (fidx >= 0) dlg_tier[fidx] = 1;
        }
        sb_free(&colq);

        sb_init(&colq);
        sb_append_str(&colq, "asst_t : ("); sb_append_str(&colq, fq); sb_append_char(&colq, ')');
        sqlite3_reset(q_dlg_t2);
        sqlite3_bind_text(q_dlg_t2, 1, colq.data, -1, SQLITE_TRANSIENT);
        while (sqlite3_step(q_dlg_t2) == SQLITE_ROW) {
            int fidx = i64map_get(&file_by_id, sqlite3_column_int64(q_dlg_t2, 0));
            if (fidx >= 0 && dlg_tier[fidx] == 0) dlg_tier[fidx] = 2;
        }
        sb_free(&colq);

        /* Helper macro to credit a file hit */
        #define CREDIT_FILE(FIDX, SCORE, TIER) do { \
            file_matched_global[FIDX] = 1; \
            FileRow *fr = &files[FIDX]; \
            if (fr->is_orphan && orphan_last_term[FIDX] != (int)ti) { \
                orphan_last_term[FIDX] = (int)ti; \
                orphan_terms_seen[FIDX]++; \
            } \
            if (fr->owner_idx >= 0) { \
                OwnerAccum *oa = &accums[fr->owner_idx]; \
                bool has_f = false; \
                for (size_t _k = 0; _k < oa->mf_len; _k++) if (oa->matched_files[_k] == (FIDX)) { has_f = true; break; } \
                if (!has_f) { \
                    if (oa->mf_len == oa->mf_cap) { oa->mf_cap = oa->mf_cap ? oa->mf_cap * 2 : 4; oa->matched_files = (int *)realloc(oa->matched_files, oa->mf_cap * sizeof(int)); } \
                    oa->matched_files[oa->mf_len++] = (FIDX); \
                } \
                if (strcmp(fr->role, "child") == 0) { \
                    if ((SCORE) > oa->max_child) oa->max_child = (SCORE); \
                    oa->child_count++; \
                } else { \
                    oa->main_score += (SCORE); \
                    if ((TIER) < oa->best_tier) oa->best_tier = (TIER); \
                } \
                if (oa->last_term_seen != (int)ti) { \
                    oa->last_term_seen = (int)ti; \
                    oa->terms_seen++; \
                } \
            } \
            if (hist_len > 0 && strmap_get(&hist_by_path, fr->path) >= 0) { \
                for (size_t _hi = 0; _hi < hist_len; _hi++) { \
                    if (strcmp(hist_edges[_hi].seg_path, fr->path) != 0) continue; \
                    int _ho = hist_edges[_hi].owner_idx; \
                    if (_ho == fr->owner_idx) continue; \
                    OwnerAccum *oa = &accums[_ho]; \
                    bool has_f = false; \
                    for (size_t _k = 0; _k < oa->mf_len; _k++) if (oa->matched_files[_k] == (FIDX)) { has_f = true; break; } \
                    if (!has_f) { \
                        if (oa->mf_len == oa->mf_cap) { oa->mf_cap = oa->mf_cap ? oa->mf_cap * 2 : 4; oa->matched_files = (int *)realloc(oa->matched_files, oa->mf_cap * sizeof(int)); } \
                        oa->matched_files[oa->mf_len++] = (FIDX); \
                    } \
                    oa->main_score += (SCORE); \
                    if ((TIER) < oa->best_tier) oa->best_tier = (TIER); \
                    if (oa->last_term_seen != (int)ti) { \
                        oa->last_term_seen = (int)ti; \
                        oa->terms_seen++; \
                    } \
                } \
            } \
        } while (0)

        sqlite3_reset(q_dlg);
        sqlite3_bind_text(q_dlg, 1, fq, -1, SQLITE_STATIC);
        while (sqlite3_step(q_dlg) == SQLITE_ROW) {
            int fidx = i64map_get(&file_by_id, sqlite3_column_int64(q_dlg, 0));
            if (fidx < 0) continue;
            double sc = sqlite3_column_double(q_dlg, 1);
            if (sc < 0) sc = 0;
            int tier = dlg_tier[fidx] ? dlg_tier[fidx] : 3;
            CREDIT_FILE(fidx, sc, tier);
        }

        sqlite3_reset(q_out);
        sqlite3_bind_text(q_out, 1, fq, -1, SQLITE_STATIC);
        while (sqlite3_step(q_out) == SQLITE_ROW) {
            int fidx = i64map_get(&file_by_id, sqlite3_column_int64(q_out, 0));
            if (fidx < 0) continue;
            CREDIT_FILE(fidx, 0.3, 3);
        }
        #undef CREDIT_FILE
    }

    sqlite3_finalize(q_meta); sqlite3_finalize(q_meta_t1);
    sqlite3_finalize(q_dlg); sqlite3_finalize(q_dlg_t1); sqlite3_finalize(q_dlg_t2);
    sqlite3_finalize(q_out);
    free(meta_t1); free(dlg_tier);

    /* If any orphan matched all terms, fallback to sessions-core for exact orphan verification */
    bool has_matched_orphan = false;
    for (size_t i = 0; i < files_len; i++) {
        if (orphan_terms_seen[i] >= (int)nterms) { has_matched_orphan = true; break; }
    }
    size_t matched_files_count = 0;
    for (size_t i = 0; i < files_len; i++) if (file_matched_global[i]) matched_files_count++;
    free(file_matched_global); free(orphan_terms_seen); free(orphan_last_term);

    int ret = -1;
    RankedOwner *ranked = NULL;
    size_t ranked_len = 0;
    VerifiedResult *verified = NULL;
    size_t verified_len = 0;

    if (has_matched_orphan) goto cleanup_search;

    /* 4. Score & rank owners */
    double now_sec = now_ms() / 1000.0;
    ranked = (RankedOwner *)malloc((sess_len + 1) * sizeof(RankedOwner));
    for (size_t i = 0; i < sess_len; i++) {
        if (accums[i].terms_seen < (int)nterms) continue;
        double child_boost = accums[i].child_count > 0
            ? (0.6 * accums[i].max_child + 0.1 * log2(1.0 + (double)accums[i].child_count))
            : 0.0;
        double tier_bonus = (accums[i].best_tier == 1) ? 3.0 : (accums[i].best_tier == 2) ? 1.5 : 0.5;
        double age_days = (now_sec - sessions[i].mtime) / 86400.0;
        if (age_days < 0) age_days = 0;
        double recency = 1.0 / (1.0 + age_days / 30.0);
        double score = (accums[i].meta_score + accums[i].main_score + child_boost + tier_bonus) * (1.0 + 0.35 * recency);
        ranked[ranked_len].owner_idx = (int)i;
        ranked[ranked_len].score = score;
        ranked[ranked_len].tier = accums[i].best_tier;
        ranked_len++;
    }

    g_sort_sessions = sessions;
    g_sort_by_time = (sort_opt && strcmp(sort_opt, "time") == 0);
    qsort(ranked, ranked_len, sizeof(RankedOwner), cmp_ranked_owner);

    double tp2 = prof ? now_ms() : 0;
    /* 5. Top-K literal verification via file_events_cache (zstd) */
    verified = (VerifiedResult *)calloc((size_t)limit + 1, sizeof(VerifiedResult));
    bool high_freq = ranked_len > (size_t)limit;
    uint64_t all_terms_mask = (nterms >= 64) ? ~0ULL : ((1ULL << nterms) - 1ULL);
    size_t checked = 0;

    for (size_t ri = 0; ri < ranked_len && verified_len < (size_t)limit; ri++) {
        checked++;
        int oidx = ranked[ri].owner_idx;
        const SessionRow *s = &sessions[oidx];
        const OwnerAccum *oa = &accums[oidx];
        if (s->history_base && s->history_base[0]) goto cleanup_search;

        /* metaHits */
        uint64_t seen = 0;
        RankedHit meta_best[6];
        int meta_best_len = 0;
        const char *mfields[6] = {"name", "star_note", "first_msg", "id", "session_id", "source_path"};
        const char *mvals[6] = {s->display_name, s->star_note, s->first_msg, s->id,
                                s->session_id ? s->session_id : "", s->source_path};
        for (int mf = 0; mf < 6; mf++) {
            const char *val = mvals[mf];
            size_t vlen = strlen(val);
            uint64_t mm = 0;
            int mc = 0;
            for (size_t ti = 0; ti < nterms; ti++) {
                if (find_icase_first(val, vlen, terms[ti].lower, terms[ti].lower_len)) {
                    mm |= (1ULL << ti);
                    mc++;
                }
            }
            if (mc > 0) {
                seen |= mm;
                RankedHit rh;
                memset(&rh, 0, sizeof(rh));
                rh.kind = KIND_META;
                rh.field = xstrdup(mfields[mf]);
                rh.snippet = make_snippet(val, terms, nterms, KIND_META);
                rh.term_count = mc;
                meta_best[meta_best_len++] = rh;
            }
        }

        /* Locate matched main file and child files */
        int main_fidx = -1;
        int child_fidxs[256];
        size_t child_flen = 0;
        for (size_t k = 0; k < oa->mf_len; k++) {
            int fidx = oa->matched_files[k];
            if (strcmp(files[fidx].role, "child") != 0 || strcmp(files[fidx].path, s->source_path) == 0) {
                if (strcmp(files[fidx].path, s->source_path) == 0) main_fidx = fidx;
            }
            if (strcmp(files[fidx].role, "child") == 0 && files[fidx].owner_idx == oidx) {
                if (child_flen < 256) child_fidxs[child_flen++] = fidx;
            }
        }
        g_sort_files = files;
        if (child_flen > 1) qsort(child_fidxs, child_flen, sizeof(int), cmp_child_mtime_desc);

        Tally main_tally;
        memset(&main_tally, 0, sizeof(main_tally));
        bool have_main = false;
        if (main_fidx >= 0) {
            if (!tally_from_cache(db, files[main_fidx].file_id, files[main_fidx].signature,
                                  terms, nterms, "main", &main_tally)) {
                for (int k = 0; k < meta_best_len; k++) ranked_hit_free(&meta_best[k]);
                goto cleanup_search;
            }
            have_main = true;
            seen |= main_tally.seen_mask;
        }

        VerifiedThread *vthreads = NULL;
        size_t vthreads_len = 0, vthreads_cap = 0;
        RankedHit all_best[3];
        int all_best_len = 0;
        memset(all_best, 0, sizeof(all_best));
        for (int k = 0; k < meta_best_len; k++) insert_best_hit(all_best, &all_best_len, meta_best[k]);
        if (have_main) {
            for (int k = 0; k < main_tally.best_len; k++) {
                insert_best_hit(all_best, &all_best_len, main_tally.best[k]);
                memset(&main_tally.best[k], 0, sizeof(RankedHit));
            }
            main_tally.best_len = 0;
        }

        int child_reads = 0;
        for (size_t ci = 0; ci < child_flen; ci++) {
            if (high_freq && seen == all_terms_mask && child_reads >= 3) break;
            child_reads++;
            int fidx = child_fidxs[ci];
            Tally ct;
            if (!tally_from_cache(db, files[fidx].file_id, files[fidx].signature,
                                  terms, nterms, files[fidx].thread, &ct)) {
                for (int k = 0; k < all_best_len; k++) ranked_hit_free(&all_best[k]);
                for (size_t k = 0; k < vthreads_len; k++) { free(vthreads[k].thread); free(vthreads[k].label); }
                free(vthreads);
                goto cleanup_search;
            }
            if (ct.hits > 0 || ct.seen_mask != 0) {
                seen |= ct.seen_mask;
                if (ct.hits > 0) {
                    if (vthreads_len == vthreads_cap) {
                        vthreads_cap = vthreads_cap ? vthreads_cap * 2 : 8;
                        vthreads = (VerifiedThread *)realloc(vthreads, vthreads_cap * sizeof(VerifiedThread));
                    }
                    vthreads[vthreads_len].thread = xstrdup(files[fidx].thread);
                    vthreads[vthreads_len].label = xstrdup(files[fidx].label[0] ? files[fidx].label : files[fidx].thread);
                    vthreads[vthreads_len].hits = ct.hits;
                    vthreads_len++;
                }
                for (int k = 0; k < ct.best_len; k++) {
                    insert_best_hit(all_best, &all_best_len, ct.best[k]);
                    memset(&ct.best[k], 0, sizeof(RankedHit));
                }
                ct.best_len = 0;
            }
            tally_free(&ct);
        }

        if (seen != all_terms_mask) {
            for (int k = 0; k < all_best_len; k++) ranked_hit_free(&all_best[k]);
            for (size_t k = 0; k < vthreads_len; k++) { free(vthreads[k].thread); free(vthreads[k].label); }
            free(vthreads);
            continue;
        }

        VerifiedResult *vr = &verified[verified_len++];
        vr->owner_idx = oidx;
        for (int k = 0; k < 5; k++) vr->counts[k] = have_main ? main_tally.counts[k] : 0;
        vr->counts[5] = meta_best_len;
        bool about = false;
        for (int k = 0; k < all_best_len; k++) {
            vr->best[k] = all_best[k];
        }
        vr->best_len = all_best_len;
        /* Check if any meta hit was tier1 (name/star_note/first_msg) */
        for (int mf = 0; mf < 3; mf++) {
            const char *val = mvals[mf];
            size_t vlen = strlen(val);
            for (size_t ti = 0; ti < nterms; ti++) {
                if (find_icase_first(val, vlen, terms[ti].lower, terms[ti].lower_len)) { about = true; break; }
            }
            if (about) break;
        }
        vr->tier = (about || vr->counts[0] > 0) ? 1 : (vr->counts[1] > 0 ? 2 : 3);
        vr->threads = vthreads;
        vr->threads_len = vthreads_len;
    }

    double tp3 = prof ? now_ms() : 0;
    if (prof) fprintf(stderr, "[prof] load=%.2fms fts=%.2fms topk=%.2fms (files=%zu sql=%.2f zstd=%.2f bytes=%.1fMB scan=%.2f) total=%.2fms\n",
                      tp1 - tp0, tp2 - tp1, tp3 - tp2, g_prof_files, g_prof_sql_ms, g_prof_zstd_ms, (double)g_prof_zstd_bytes / 1048576.0, g_prof_scan_ms, tp3 - tp0);
    /* 6. Render output (100% compatible with src/cli.ts) */
    size_t total_matches = verified_len + (ranked_len - checked);
    if (json) {
        StrBuf out;
        sb_init(&out);
        char num[512];
        snprintf(num, sizeof(num), "{\n  \"total\": %zu,\n  \"results\": [", total_matches);
        sb_append_str(&out, num);
        for (size_t i = 0; i < verified_len; i++) {
            const VerifiedResult *vr = &verified[i];
            const SessionRow *s = &sessions[vr->owner_idx];
            if (i > 0) sb_append_char(&out, ',');
            sb_append_str(&out, "\n    {\n      \"id\": "); sb_append_json_str(&out, s->id);
            if (strcmp(s->source_kind, "archive") == 0) {
                if (s->session_id) { sb_append_str(&out, ",\n      \"session_id\": "); sb_append_json_str(&out, s->session_id); }
                if (s->source_id) { sb_append_str(&out, ",\n      \"source_id\": "); sb_append_json_str(&out, s->source_id); }
                if (s->source_label) { sb_append_str(&out, ",\n      \"source_label\": "); sb_append_json_str(&out, s->source_label); }
                if (s->source_scope) { sb_append_str(&out, ",\n      \"source_scope\": "); sb_append_json_str(&out, s->source_scope); }
                sb_append_str(&out, ",\n      \"source_kind\": \"archive\"");
                sb_append_str(&out, ",\n      \"root_id\": "); sb_append_json_str(&out, s->root_id);
            }
            if (s->primary_action_json && s->primary_action_json[0]) {
                sb_append_str(&out, ",\n      \"primary_action\": "); sb_append_str(&out, s->primary_action_json);
            }
            sb_append_str(&out, ",\n      \"tool\": "); sb_append_json_str(&out, s->tool);
            if (s->client && s->client[0]) { sb_append_str(&out, ",\n      \"client\": "); sb_append_json_str(&out, s->client); }
            sb_append_str(&out, ",\n      \"source_path\": "); sb_append_json_str(&out, s->source_path);
            sb_append_str(&out, ",\n      \"cwd\": "); sb_append_json_str(&out, s->cwd);
            sb_append_str(&out, ",\n      \"name\": "); sb_append_json_str(&out, s->display_name);
            sb_append_str(&out, ",\n      \"first_msg\": "); sb_append_json_str(&out, s->first_msg);
            snprintf(num, sizeof(num), ",\n      \"mtime\": %.17g,\n      \"birth\": %.17g,\n      \"size_kb\": %lld",
                     s->mtime, s->birth, s->size_kb);
            sb_append_str(&out, num);
            sb_append_str(&out, ",\n      \"model\": "); sb_append_json_str(&out, s->model);
            if (s->thinking_level && s->thinking_level[0]) {
                sb_append_str(&out, ",\n      \"thinking_level\": "); sb_append_json_str(&out, s->thinking_level);
            }
            snprintf(num, sizeof(num), ",\n      \"starred\": %s,\n      \"star_note\": ", s->starred ? "true" : "false");
            sb_append_str(&out, num); sb_append_json_str(&out, s->star_note);
            snprintf(num, sizeof(num), ",\n      \"archived\": %s", s->archived ? "true" : "false");
            sb_append_str(&out, num);
            if (s->pinned) sb_append_str(&out, ",\n      \"pinned\": true");
            sb_append_str(&out, ",\n      \"status\": "); sb_append_json_str(&out, s->status);
            sb_append_str(&out, ",\n      \"snippet\": ");
            sb_append_json_str(&out, vr->best_len > 0 ? vr->best[0].snippet : "");
            snprintf(num, sizeof(num),
                     ",\n      \"match\": {\n        \"tier\": %d,\n        \"counts\": {\n"
                     "          \"user\": %d,\n          \"assistant\": %d,\n          \"thinking\": %d,\n"
                     "          \"tool_call\": %d,\n          \"tool_output\": %d,\n          \"meta\": %d\n        },\n        \"threads\": [",
                     vr->tier, vr->counts[0], vr->counts[1], vr->counts[2], vr->counts[3], vr->counts[4], vr->counts[5]);
            sb_append_str(&out, num);
            for (size_t t = 0; t < vr->threads_len; t++) {
                if (t > 0) sb_append_char(&out, ',');
                sb_append_str(&out, "\n          {\n            \"thread\": "); sb_append_json_str(&out, vr->threads[t].thread);
                sb_append_str(&out, ",\n            \"label\": "); sb_append_json_str(&out, vr->threads[t].label);
                snprintf(num, sizeof(num), ",\n            \"hits\": %d\n          }", vr->threads[t].hits);
                sb_append_str(&out, num);
            }
            sb_append_str(&out, vr->threads_len ? "\n        ],\n        \"best\": [" : "],\n        \"best\": [");
            for (int b = 0; b < vr->best_len; b++) {
                const RankedHit *h = &vr->best[b];
                if (b > 0) sb_append_char(&out, ',');
                sb_append_str(&out, "\n          {\n            \"kind\": "); sb_append_json_str(&out, KIND_NAMES[h->kind]);
                if (h->kind == KIND_META) {
                    sb_append_str(&out, ",\n            \"field\": "); sb_append_json_str(&out, h->field);
                } else {
                    sb_append_str(&out, ",\n            \"thread\": "); sb_append_json_str(&out, h->thread);
                    snprintf(num, sizeof(num), ",\n            \"ordinal\": %d", h->ordinal);
                    sb_append_str(&out, num);
                    if (h->tool) { sb_append_str(&out, ",\n            \"tool\": "); sb_append_json_str(&out, h->tool); }
                }
                sb_append_str(&out, ",\n            \"snippet\": "); sb_append_json_str(&out, h->snippet);
                sb_append_str(&out, "\n          }");
            }
            sb_append_str(&out, vr->best_len ? "\n        ]\n      }" : "]\n      }");
            if (!s->primary_action_json || !s->primary_action_json[0]) {
                char *rcmd = format_resume_cmd(s);
                sb_append_str(&out, ",\n      \"resume_command\": ");
                sb_append_json_str(&out, rcmd);
                free(rcmd);
            }
            sb_append_str(&out, "\n    }");
        }
        sb_append_str(&out, verified_len ? "\n  ],\n  \"coverage\": {\n" : "],\n  \"coverage\": {\n");
        snprintf(num, sizeof(num),
                 "    \"indexed_files\": %zu,\n    \"matched_files\": %zu,\n    \"unreadable_files\": %zu,\n"
                 "    \"orphan_files\": 0,\n    \"evicted_tool_out_files\": %d,\n    \"unreadable\": [",
                 indexed_files_count, matched_files_count, unreadable_len, evicted_count);
        sb_append_str(&out, num);
        for (size_t u = 0; u < unreadable_len; u++) {
            if (u > 0) sb_append_char(&out, ',');
            sb_append_str(&out, "\n      "); sb_append_json_str(&out, unreadable_paths[u]);
        }
        sb_append_str(&out, unreadable_len ? "\n    ],\n    \"orphans\": []\n  }\n}\n" : "],\n    \"orphans\": []\n  }\n}\n");
        fwrite(out.data, 1, out.len, stdout);
        sb_free(&out);
    } else {
        StrBuf cov;
        sb_init(&cov);
        char cbuf[256];
        snprintf(cbuf, sizeof(cbuf), "索引 %zu 个文件，命中 %zu，不可读 %zu，孤儿 0",
                 indexed_files_count, matched_files_count, unreadable_len);
        sb_append_str(&cov, cbuf);
        if (evicted_count > 0) {
            snprintf(cbuf, sizeof(cbuf), "，裁剪工具输出 %d", evicted_count);
            sb_append_str(&cov, cbuf);
        }
        if (verified_len == 0) {
            printf("没有匹配的 session（%s）\n", cov.data);
        } else {
            printf("共 %zu 个匹配 session，显示 %zu 个（%s）\n", total_matches, verified_len, cov.data);
            for (size_t i = 0; i < verified_len; i++) {
                const VerifiedResult *vr = &verified[i];
                const SessionRow *s = &sessions[vr->owner_idx];
                char id8[16], tlbl[32], ts[32], tcwd[PATH_MAX];
                snprintf(id8, sizeof(id8), "%.8s", s->id);
                format_tool_label(s, tlbl, sizeof(tlbl));
                format_stamp(s->mtime, ts, sizeof(ts));
                format_tilde(s->cwd, home, tcwd, sizeof(tcwd));
                char *title = collapse_and_limit(s->display_name[0] ? s->display_name : s->first_msg, 80, true);
                printf("%s %s %s %s %s  %s\n", vr->tier == 1 ? "★" : " ", id8, tlbl, ts, tcwd, title);
                free(title);

                StrBuf cnts;
                sb_init(&cnts);
                for (int k = 0; k < 6; k++) {
                    if (vr->counts[k] > 0) {
                        if (cnts.len > 0) sb_append_char(&cnts, ' ');
                        char b[32]; snprintf(b, sizeof(b), "%s%d", KIND_SHORT[k], vr->counts[k]);
                        sb_append_str(&cnts, b);
                    }
                }
                int sub = 0;
                for (size_t t = 0; t < vr->threads_len; t++) sub += vr->threads[t].hits;
                if (sub > 0) {
                    if (cnts.len > 0) sb_append_char(&cnts, ' ');
                    char b[32]; snprintf(b, sizeof(b), "sub%d", sub);
                    sb_append_str(&cnts, b);
                }
                if (vr->best_len > 0) {
                    const RankedHit *bh = &vr->best[0];
                    char hlbl[128];
                    if (bh->kind == KIND_META) {
                        snprintf(hlbl, sizeof(hlbl), "meta:%s", bh->field);
                    } else {
                        char tpref[64] = "";
                        if (strcmp(bh->thread, "main") != 0) snprintf(tpref, sizeof(tpref), "%s:", bh->thread);
                        if (bh->tool) snprintf(hlbl, sizeof(hlbl), "#%s%d %s [%s]", tpref, bh->ordinal, KIND_SHORT[bh->kind], bh->tool);
                        else snprintf(hlbl, sizeof(hlbl), "#%s%d %s", tpref, bh->ordinal, KIND_SHORT[bh->kind]);
                    }
                    char *snip = collapse_and_limit(bh->snippet, 120, true);
                    printf("    %s  %s  %s\n", cnts.data ? cnts.data : "", hlbl, snip);
                    free(snip);
                } else {
                    printf("    %s\n", cnts.data ? cnts.data : "");
                }
                sb_free(&cnts);
            }
        }
        for (size_t u = 0; u < unreadable_len && u < LISTED_LIMIT; u++) {
            printf("不可读 %s\n", unreadable_paths[u]);
        }
        sb_free(&cov);
    }
    ret = 0;

cleanup_search:
    if (verified) {
        for (size_t i = 0; i < verified_len; i++) {
            for (int k = 0; k < verified[i].best_len; k++) ranked_hit_free(&verified[i].best[k]);
            for (size_t t = 0; t < verified[i].threads_len; t++) {
                free(verified[i].threads[t].thread); free(verified[i].threads[t].label);
            }
            free(verified[i].threads);
        }
        free(verified);
    }
    free(ranked);
    for (size_t i = 0; i < sess_len; i++) free(accums[i].matched_files);
    free(accums);
    i64map_free(&file_by_id);
    for (size_t i = 0; i < files_len; i++) {
        free(files[i].path); free(files[i].owner_id); free(files[i].role);
        free(files[i].thread); free(files[i].label); free(files[i].tool);
        free(files[i].signature); free(files[i].cwd);
    }
    free(files);
    for (size_t i = 0; i < unreadable_len; i++) free(unreadable_paths[i]);
    free(unreadable_paths);
    strmap_free(&hist_by_path);
    for (size_t i = 0; i < hist_len; i++) free(hist_edges[i].seg_path);
    free(hist_edges);
    i64map_free(&sess_by_rowid);
    strmap_free(&sess_by_id);

fail_cleanup:
    for (size_t i = 0; i < sess_len; i++) {
        free(sessions[i].id); free(sessions[i].tool); free(sessions[i].client);
        free(sessions[i].source_kind); free(sessions[i].source_id); free(sessions[i].source_label);
        free(sessions[i].source_scope); free(sessions[i].root_id); free(sessions[i].session_id);
        free(sessions[i].source_path); free(sessions[i].original_id); free(sessions[i].cwd);
        free(sessions[i].name); free(sessions[i].first_msg); free(sessions[i].model);
        free(sessions[i].thinking_level); free(sessions[i].history_base); free(sessions[i].primary_action_json);
        free(sessions[i].display_name); free(sessions[i].star_note); free(sessions[i].status);
    }
    free(sessions);
    marks_free(&marks);
    for (size_t i = 0; i < nterms; i++) { free(terms[i].raw); free(terms[i].lower); free(terms[i].fts_query); }
    return ret;
}

/* ==================== Background ChatGPT Work Sync Trigger ==================== */

static void maybe_spawn_bg_chatgpt_sync(const char *core_path, const char *home, const char *data_dir) {
    const char *disabled = getenv("AGENT_SESSIONS_NO_AUTO_SYNC");
    if (disabled && strcmp(disabled, "1") == 0) return;

    char db_path[PATH_MAX], wal_path[PATH_MAX], auth_path[PATH_MAX], state_path[PATH_MAX], lock_path[PATH_MAX];
    snprintf(db_path, sizeof(db_path), "%s/.codex/sqlite/codex.db", home);
    snprintf(auth_path, sizeof(auth_path), "%s/.codex/auth.json", home);
    struct stat db_st, auth_st;
    if (stat(db_path, &db_st) != 0 || stat(auth_path, &auth_st) != 0) return;

    double now = now_ms();
    snprintf(lock_path, sizeof(lock_path), "%s/chatgpt-mirror/.sync.lock", data_dir);
    struct stat lock_st;
    if (stat(lock_path, &lock_st) == 0 && (now - stat_mtime_ms(&lock_st)) < 600000.0) return;

    snprintf(state_path, sizeof(state_path), "%s/chatgpt-mirror/.sync-state.json", data_dir);
    struct stat state_st;
    bool due = false;
    if (stat(state_path, &state_st) != 0) {
        due = true;
    } else {
        double last_ms = stat_mtime_ms(&state_st);
        if (now - last_ms < 300000.0) return; /* 5 min cooldown */
        if (now - last_ms >= 1800000.0) {
            due = true; /* 30 min archived check cooldown */
        } else if (stat_mtime_ms(&db_st) > last_ms) {
            due = true;
        } else {
            snprintf(wal_path, sizeof(wal_path), "%s/.codex/sqlite/codex.db-wal", home);
            struct stat wal_st;
            if (stat(wal_path, &wal_st) == 0 && stat_mtime_ms(&wal_st) > last_ms) due = true;
        }
    }
    if (!due) return;

    pid_t pid = fork();
    if (pid == 0) {
        setsid();
        pid_t pid2 = fork();
        if (pid2 == 0) {
            int devnull = open("/dev/null", O_RDWR);
            if (devnull >= 0) {
                dup2(devnull, STDIN_FILENO);
                dup2(devnull, STDOUT_FILENO);
                dup2(devnull, STDERR_FILENO);
                if (devnull > 2) close(devnull);
            }
            setenv("AGENT_SESSIONS_NO_AUTO_SYNC", "1", 1);
            char *sync_argv[] = { (char *)core_path, "sync", "chatgpt", "--quiet", NULL };
            execv(core_path, sync_argv);
            _exit(127);
        }
        _exit(0);
    } else if (pid > 0) {
        int status = 0;
        waitpid(pid, &status, 0);
    }
}

/* ==================== Main Entrypoint ==================== */

static const char *find_subcommand(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "-v") == 0 || strcmp(argv[i], "--verbose") == 0 || strcmp(argv[i], "--json") == 0) continue;
        return argv[i];
    }
    return NULL;
}

int main(int argc, char **argv) {
    const char *home = get_home_dir();
    char core_path[PATH_MAX];
    resolve_core_path(argv[0], core_path, sizeof(core_path));

    if (!home) exec_core(core_path, argc, argv);

    char data_dir[PATH_MAX];
    get_data_dir(home, data_dir, sizeof(data_dir));

    /* 1. No args -> print last-active.txt snapshot */
    if (argc == 1) {
        char snap[PATH_MAX];
        snprintf(snap, sizeof(snap), "%s/last-active.txt", data_dir);
        FILE *fp = fopen(snap, "rb");
        if (!fp) {
            printf("还没有快照（session-tracker 每 5 分钟生成）\n");
            return 0;
        }
        char buf[8192];
        size_t n;
        while ((n = fread(buf, 1, sizeof(buf), fp)) > 0) fwrite(buf, 1, n, stdout);
        fclose(fp);
        putchar('\n');
        return 0;
    }

    /* 2. Internal commands -> direct exec to sessions-core */
    if (strcmp(argv[1], "_serve") == 0 || strcmp(argv[1], "_daemon") == 0) {
        exec_core(core_path, argc, argv);
    }

    /* 3. -h / --help anywhere */
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
            printf("%s\n", HELP_TEXT);
            return 0;
        }
    }

    /* 4. --version */
    if (strcmp(argv[1], "--version") == 0) {
        printf("sessions %s\n", SESSIONS_VERSION);
        return 0;
    }

    const char *no_native = getenv("SESSIONS_NO_NATIVE");
    bool native_ok = !(no_native && strcmp(no_native, "1") == 0);
    const char *cmd = find_subcommand(argc, argv);

    if (native_ok && cmd) {
        bool verbose = false, json = false;
        for (int i = 1; i < argc; i++) {
            if (strcmp(argv[i], "-v") == 0 || strcmp(argv[i], "--verbose") == 0) verbose = true;
            if (strcmp(argv[i], "--json") == 0) json = true;
        }

        /* 5. stars (pure JSON file read, <2ms) */
        if (strcmp(cmd, "stars") == 0 && !verbose && argc == 2) {
            return cmd_stars(data_dir);
        }

        /* 6. index --status (native read-only SQLite when fresh, <4ms) */
        if (strcmp(cmd, "index") == 0 && !verbose) {
            bool has_write_flag = false;
            for (int i = 1; i < argc; i++) {
                if (strcmp(argv[i], "--rebuild") == 0 || strcmp(argv[i], "--optimize") == 0) has_write_flag = true;
            }
            if (!has_write_flag) {
                char db_path[PATH_MAX];
                snprintf(db_path, sizeof(db_path), "%s/search-index.sqlite", data_dir);
                sqlite3 *db = open_readonly_db(db_path);
                if (db) {
                    if (is_index_fresh(db, home, data_dir)) {
                        int rc = cmd_index_status(db, db_path, json);
                        sqlite3_close(db);
                        return rc;
                    }
                    sqlite3_close(db);
                }
            }
        }

        /* 7. find (native read-only SQLite FTS5 + zstd cache when fresh, 3-15ms) */
        if (strcmp(cmd, "find") == 0 && !verbose) {
            char db_path[PATH_MAX];
            snprintf(db_path, sizeof(db_path), "%s/search-index.sqlite", data_dir);
            sqlite3 *db = open_readonly_db(db_path);
            if (db) {
                if (is_index_fresh(db, home, data_dir)) {
                    int rc = try_native_find(db, home, data_dir, argc, argv);
                    sqlite3_close(db);
                    if (rc == 0) {
                        maybe_spawn_bg_chatgpt_sync(core_path, home, data_dir);
                        return 0;
                    }
                } else {
                    sqlite3_close(db);
                }
            }
        }
    }

    /* 8. Daemon-eligible commands -> ultra-light POSIX Unix socket RPC (<1ms IPC) */
    if (cmd && (strcmp(cmd, "find") == 0 || strcmp(cmd, "show") == 0 ||
                strcmp(cmd, "list") == 0 || strcmp(cmd, "index") == 0)) {
        return run_via_daemon_or_exec(core_path, data_dir, argc, argv);
    }

    /* 9. Remaining commands (star, unstar, dash, unknown) -> execv sessions-core */
    exec_core(core_path, argc, argv);
    return 1;
}
