import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger";
import type { Request } from "express";
import { auditRequestContext } from "../audit/audit-request.util.js";
import { ApiScope } from "../auth/auth.constants.js";
import type { ApiPrincipal } from "../auth/auth.types.js";
import { CurrentPrincipal } from "../auth/current-principal.decorator.js";
import { RequireScopes } from "../auth/require-scopes.decorator.js";
import { ClientWebhookDeliveriesService } from "./client-webhook-deliveries.service.js";
import { ListClientWebhookDeliveriesQueryDto } from "./dto/client-webhook-delivery-query.dto.js";
import { ListClientWebhookAttemptsQueryDto } from "./dto/list-client-webhook-attempts-query.dto.js";

const deliveryIdPipe = new ParseUUIDPipe({ version: "4" });

@ApiTags("client-webhooks")
@ApiSecurity("apiKey")
@Controller("v1/client-webhook-deliveries")
export class ClientWebhookDeliveriesController {
  constructor(
    private readonly deliveries: ClientWebhookDeliveriesService,
  ) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  @RequireScopes(ApiScope.CLIENT_WEBHOOKS_READ)
  @ApiOperation({
    summary: "List tenant outbound webhook delivery status and retry metadata",
  })
  @ApiOkResponse({ description: "Tenant-scoped delivery page" })
  @ApiBadRequestResponse({ description: "Invalid filter or cursor" })
  list(
    @CurrentPrincipal() principal: ApiPrincipal,
    @Query() query: ListClientWebhookDeliveriesQueryDto,
  ) {
    return this.deliveries.list(principal.tenantId, query);
  }

  @Get(":id/attempts")
  @Header("Cache-Control", "private, no-store")
  @RequireScopes(ApiScope.CLIENT_WEBHOOKS_READ)
  @ApiOperation({
    summary: "List immutable delivery-attempt evidence for one tenant webhook delivery",
  })
  @ApiOkResponse({ description: "Bounded attempt-history page" })
  @ApiNotFoundResponse({ description: "Delivery not found in this tenant" })
  @ApiBadRequestResponse({ description: "Invalid attempt page parameters" })
  listAttempts(
    @CurrentPrincipal() principal: ApiPrincipal,
    @Param("id", deliveryIdPipe) id: string,
    @Query() query: ListClientWebhookAttemptsQueryDto,
  ) {
    return this.deliveries.listAttempts(
      principal.tenantId,
      id,
      query,
    );
  }

  @Post(":id/redrive")
  @Header("Cache-Control", "private, no-store")
  @RequireScopes(ApiScope.CLIENT_WEBHOOKS_WRITE)
  @ApiOperation({
    summary: "Redrive one terminally failed tenant webhook delivery",
  })
  @ApiOkResponse({ description: "Delivery reset to pending" })
  @ApiNotFoundResponse({ description: "Delivery not found in this tenant" })
  @ApiConflictResponse({
    description: "Delivery is not terminally failed or changed concurrently",
  })
  redrive(
    @CurrentPrincipal() principal: ApiPrincipal,
    @Param("id", deliveryIdPipe) id: string,
    @Req() request: Request,
  ) {
    return this.deliveries.redrive(
      principal,
      id,
      auditRequestContext(request),
    );
  }
}
