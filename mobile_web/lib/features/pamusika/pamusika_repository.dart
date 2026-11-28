import '../../core/network/api_client.dart';
import '../orders/domain/order_models.dart';
import 'pamusika_models.dart';

/// Orders from Pamusika, through the backend (Head Office staff who price orders).
class PamusikaRepository {
  PamusikaRepository(this._api);

  final ApiClient _api;

  static const _base = '/api/v1/pamusika';

  Future<PamusikaStatus> status() async => PamusikaStatus.fromJson(await _api.getJson(_base));

  /// Fetches new orders from Pamusika now; returns what is waiting afterwards.
  Future<({PamusikaStatus status, List<String> ordersCreated})> sync() async {
    final body = await _api.postJson('$_base/sync');
    final result = body['result'] as Map<String, dynamic>;
    return (
      status: PamusikaStatus.fromJson(body['status'] as Map<String, dynamic>),
      ordersCreated: [for (final number in result['ordersCreated'] as List) number as String],
    );
  }

  /// Remembers which Snackify product and unit a Pamusika name and unit mean.
  Future<({PamusikaStatus status, List<String> ordersCreated})> match({
    required String productName,
    required String unit,
    required String productId,
    required String unitId,
  }) async {
    final body = await _api.putJson('$_base/matches', {
      'productName': productName,
      'unit': unit,
      'productId': productId,
      'unitId': unitId,
    });
    return (
      status: PamusikaStatus.fromJson(body['status'] as Map<String, dynamic>),
      ordersCreated: [for (final number in body['ordersCreated'] as List) number as String],
    );
  }

  /// Sends an approved order's bill to Pamusika again.
  Future<SubsidiaryOrder> sendBill(String orderId) async {
    final body = await _api.postJson('$_base/orders/$orderId/send-bill');
    return SubsidiaryOrder.fromJson(body['order'] as Map<String, dynamic>);
  }
}
