import Foundation

// WebKit can acknowledge a cookie write before its network process flushes it
// to disk. Offline login must survive termination immediately after a response.
final class OfflineCookies {
    static let shared = OfflineCookies()
    private struct Entry: Codable {
        let name: String
        let value: String
        let path: String
        let expires: Date?
    }
    private var sessions: [String: [Entry]] = [:]

    // Access is serialized on the main queue alongside the plugin's cookie calls.
    private func file(_ url: URL) throws -> URL {
        guard let host = url.host, host.range(of: #"^[0-9a-f]{40}\.offline\.invalid$"#, options: .regularExpression) != nil else {
            throw URLError(.badURL)
        }
        let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("WorkersOfflineCookies", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent(host)
    }
    private func entries(_ url: URL) throws -> [Entry] {
        let location = try file(url)
        let persistent: [Entry]
        do {
            persistent = try JSONDecoder().decode([Entry].self, from: Data(contentsOf: location))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            persistent = []
        }
        return ((sessions[url.host!] ?? []) + persistent).filter { ($0.expires ?? .distantFuture) > Date() }
    }
    func get(_ url: URL) throws -> String {
        // Cookie paths match the HTTP path, including escapes and trailing slashes.
        guard let encodedPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath else {
            throw URLError(.badURL)
        }
        let path = encodedPath.isEmpty ? "/" : encodedPath
        return try entries(url).filter { cookie in
            path == cookie.path || path.hasPrefix(cookie.path.hasSuffix("/") ? cookie.path : cookie.path + "/")
        }.sorted { $0.path.count > $1.path.count }.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }
    func set(_ headers: [String], for url: URL) throws {
        var values = try entries(url)
        for header in headers {
            for cookie in HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: url) {
                guard cookie.domain.lowercased() == url.host?.lowercased() else { continue }
                values.removeAll { $0.name == cookie.name && $0.path == cookie.path }
                let entry = Entry(name: cookie.name, value: cookie.value, path: cookie.path, expires: cookie.expiresDate)
                if (entry.expires ?? .distantFuture) > Date() { values.append(entry) }
            }
        }
        let data = try JSONEncoder().encode(values.filter { $0.expires != nil })
        try data.write(to: file(url), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        sessions[url.host!] = values.filter { $0.expires == nil }
    }
}
