import CloudKit
import ExpoModulesCore

/**
 * A thin bridge to the user's CloudKit private database. It knows nothing about
 * budgets: a record is an opaque JSON `payload` plus the `updatedAt` it was
 * written with, filed under its table's name as the record type and its row id
 * as the record name. Conflict rules, ordering and the outbox all live in
 * `src/sync/`, where they can be tested without a device.
 *
 * Everything sits in one custom zone, because only a custom zone offers change
 * tokens — the "what changed since I last asked" that makes a pull cheap.
 */
public class ICloudSyncModule: Module {
  private lazy var container = CKContainer(identifier: "iCloud.com.framefr.budget")
  private var database: CKDatabase { container.privateCloudDatabase }
  private let zoneID = CKRecordZone.ID(zoneName: "Budget", ownerName: CKCurrentUserDefaultName)

  public func definition() -> ModuleDefinition {
    Name("ICloudSync")

    AsyncFunction("accountStatus") { () async throws -> String in
      do {
        switch try await self.container.accountStatus() {
        case .available: return "available"
        case .noAccount: return "noAccount"
        case .restricted: return "restricted"
        case .temporarilyUnavailable: return "temporarilyUnavailable"
        default: return "unknown"
        }
      } catch {
        throw bridged(error)
      }
    }

    /* Idempotent: saving a zone that already exists succeeds. */
    AsyncFunction("ensureZone") { () async throws in
      do {
        _ = try await self.database.modifyRecordZones(saving: [CKRecordZone(zoneID: self.zoneID)], deleting: [])
      } catch {
        throw bridged(error)
      }
    }

    /* One page of changes since `token` (nil = everything). The token comes back
       base64-encoded so JS can keep it in `sync_meta` as plain text. */
    AsyncFunction("fetchChanges") { (token: String?) async throws -> [String: Any] in
      do {
        var since: CKServerChangeToken?
        if let token, let data = Data(base64Encoded: token) {
          since = try NSKeyedUnarchiver.unarchivedObject(ofClass: CKServerChangeToken.self, from: data)
        }
        let result = try await self.database.recordZoneChanges(inZoneWith: self.zoneID, since: since)

        var records: [[String: Any]] = []
        for (_, outcome) in result.modificationResultsByID {
          guard case .success(let modification) = outcome else { continue }
          let record = modification.record
          guard let payload = record["payload"] as? String else { continue }
          records.append([
            "type": record.recordType,
            "id": record.recordID.recordName,
            "payload": payload,
            "updatedAt": (record["updatedAt"] as? NSNumber)?.doubleValue ?? 0,
          ])
        }
        let deletions = result.deletions.map { ["type": $0.recordType, "id": $0.recordID.recordName] }
        let next = try NSKeyedArchiver.archivedData(withRootObject: result.changeToken, requiringSecureCoding: true)

        return [
          "records": records,
          "deletions": deletions,
          "token": next.base64EncodedString(),
          "moreComing": result.moreComing,
        ]
      } catch {
        throw bridged(error)
      }
    }

    /* `.allKeys` overwrites whatever the server holds: JS pulls and resolves
       before it pushes, so the row it sends is already the winner. Not atomic —
       one bad record shouldn't hold back the rest — so failures come back per id. */
    AsyncFunction("save") { (records: [[String: Any]], deletions: [[String: String]]) async throws -> [String: Any] in
      do {
        let toSave: [CKRecord] = records.compactMap { entry in
          guard let type = entry["type"] as? String, let id = entry["id"] as? String,
                let payload = entry["payload"] as? String else { return nil }
          let record = CKRecord(recordType: type, recordID: CKRecord.ID(recordName: id, zoneID: self.zoneID))
          record["payload"] = payload as CKRecordValue
          record["updatedAt"] = NSNumber(value: Int64((entry["updatedAt"] as? Double) ?? 0))
          return record
        }
        let toDelete = deletions.compactMap { $0["id"] }.map { CKRecord.ID(recordName: $0, zoneID: self.zoneID) }

        let result = try await self.database.modifyRecords(
          saving: toSave,
          deleting: toDelete,
          savePolicy: .allKeys,
          atomically: false
        )

        var failed: [[String: String]] = []
        for (id, outcome) in result.saveResults {
          if case .failure(let error) = outcome {
            failed.append(["id": id.recordName, "code": code(for: error), "message": error.localizedDescription])
          }
        }
        for (id, outcome) in result.deleteResults {
          // Deleting what is already gone is the outcome that was wanted.
          if case .failure(let error) = outcome, (error as? CKError)?.code != .unknownItem {
            failed.append(["id": id.recordName, "code": code(for: error), "message": error.localizedDescription])
          }
        }
        return ["failed": failed]
      } catch {
        throw bridged(error)
      }
    }
  }
}

/** The few CloudKit outcomes JS acts on, named; everything else is "other". */
private func code(for error: Error) -> String {
  guard let error = error as? CKError else { return "other" }
  switch error.code {
  case .changeTokenExpired: return "tokenExpired"
  case .zoneNotFound, .userDeletedZone: return "zoneGone"
  case .notAuthenticated: return "noAccount"
  case .networkUnavailable, .networkFailure, .serviceUnavailable, .requestRateLimited, .zoneBusy:
    return "offline"
  case .quotaExceeded: return "quotaExceeded"
  default: return "other"
  }
}

private func bridged(_ error: Error) -> Exception {
  Exception(name: "CloudKitError", description: error.localizedDescription, code: code(for: error))
}
