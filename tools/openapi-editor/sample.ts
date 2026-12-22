/**
 * (internal design doc) T2.1：「載入範例」用的原創小範例（PLAN〈版面〉範例規格段）。
 * 刻意不仿 OAI Petstore；涵蓋多 tag、path-item 層 `parameters`、`x-` 擴充、本地 `$ref`、
 * 帶輕量 Markdown 的 description。不得含 publish `GENERIC_PATTERNS` 會命中的字樣
 * （`Authorization: Bearer <長 token>`、私有 Pages URL 等；`sample.test.ts` 與
 * `scripts/publish-public-openapi-fixtures.test.ts` 把關）。
 */
export const SAMPLE_SPEC = `openapi: 3.0.3
info:
  title: 社區菜園 API
  version: 1.2.0
  description: |
    管理社區菜園的**菜畦**與**澆水排程**的示範 API。

    - 所有時間皆為 ISO 8601（UTC）
    - 本範例僅供 ClientKit 編輯預覽器展示，不對應任何真實服務
  x-garden-region: north-plot
servers:
  - url: https://garden.example.com/v1
    description: 示範用網址（example.com 保留網域）
tags:
  - name: beds
    description: 菜畦（每一格種植區）
  - name: watering
    description: 澆水排程與紀錄
paths:
  /beds:
    get:
      tags: [beds]
      summary: 列出菜畦
      description: 依 \`crop\` 篩選；結果以 \`code\` 排序。
      operationId: listBeds
      parameters:
        - name: crop
          in: query
          required: false
          description: 作物名稱，例如 *番茄*
          schema:
            type: string
      responses:
        '200':
          description: 菜畦清單
          content:
            application/json:
              schema:
                type: array
                items:
                  $ref: '#/components/schemas/Bed'
  /beds/{bedId}:
    parameters:
      - $ref: '#/components/parameters/BedId'
    get:
      tags: [beds]
      summary: 取得單一菜畦
      operationId: getBed
      responses:
        '200':
          description: 菜畦內容
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Bed'
        '404':
          $ref: '#/components/responses/NotFound'
    patch:
      tags: [beds]
      summary: 更新菜畦作物
      description: |
        只會更新請求中**有給**的欄位。

        > 換作物時建議同時調整澆水排程。
      operationId: updateBed
      x-audit-log: true
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/BedUpdate'
      responses:
        '200':
          description: 更新後的菜畦
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Bed'
        '404':
          $ref: '#/components/responses/NotFound'
  /beds/{bedId}/watering:
    parameters:
      - $ref: '#/components/parameters/BedId'
    get:
      tags: [watering]
      summary: 查詢澆水排程
      operationId: getWateringPlan
      responses:
        '200':
          description: 目前的澆水排程
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/WateringPlan'
    put:
      tags: [watering]
      summary: 設定澆水排程
      description: 以新排程**整份取代**舊排程。
      operationId: setWateringPlan
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/WateringPlan'
      responses:
        '204':
          description: 已更新
components:
  parameters:
    BedId:
      name: bedId
      in: path
      required: true
      description: 菜畦代碼，例如 \`A-03\`
      schema:
        type: string
        pattern: '^[A-Z]-[0-9]{2}$'
  responses:
    NotFound:
      description: 找不到指定的菜畦
      content:
        application/json:
          schema:
            $ref: '#/components/schemas/Problem'
  schemas:
    Bed:
      type: object
      required: [code, crop]
      properties:
        code:
          type: string
          example: A-03
        crop:
          type: string
          example: 番茄
        areaSquareMeters:
          type: number
          format: float
          minimum: 0
          example: 2.5
        plantedAt:
          type: string
          format: date
          nullable: true
    BedUpdate:
      type: object
      properties:
        crop:
          type: string
        areaSquareMeters:
          type: number
          format: float
          minimum: 0
    WateringPlan:
      type: object
      required: [intervalHours, litres]
      properties:
        intervalHours:
          type: integer
          minimum: 1
          maximum: 168
          example: 24
        litres:
          type: number
          example: 1.5
        skipWhenRaining:
          type: boolean
          default: true
    Problem:
      type: object
      properties:
        title:
          type: string
        detail:
          type: string
`
